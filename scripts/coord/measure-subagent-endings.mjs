#!/usr/bin/env node
/**
 * measure-subagent-endings.mjs — plan 3110
 *
 * Measures how dispatched subagents END, across the operator's whole local transcript corpus,
 * so "subagents stall mid-run" stops being an anecdote and becomes a rate with a denominator.
 *
 * WHY THIS READS LOCAL TRANSCRIPTS AND NOT THE REPO
 * -------------------------------------------------
 * A subagent's ending is not recorded anywhere in git. It lives in the Claude Code transcript
 * tree (`~/.claude/projects/**\/*.jsonl` — junction-shared by every config dir on this machine,
 * verified 2026-08-11). That is why plan 3110 is stamped `cloudExec: false`.
 *
 * THE THREE DISPATCH MODES (all three must be counted, or the denominator is wrong)
 * --------------------------------------------------------------------------------
 *   1. sync      — Agent/Task tool_use with run_in_background:false. The agent runs to completion
 *                  inside the tool call; `toolUseResult` carries {status, content, totalDurationMs,
 *                  toolStats}. Ending is fully visible in the parent transcript.
 *   2. async     — run_in_background:true (or defaulted true). `toolUseResult` is
 *                  {isAsync:true, status:'async_launched', agentId, outputFile}. The ENDING arrives
 *                  later as a `<task-notification>` block in the parent transcript, carrying the
 *                  agent's final text in `<result>`.
 *   3. teammate  — a named agent (`name:` input). `toolUseResult.status === 'teammate_spawned'`.
 *                  Endings also arrive as task-notifications.
 *
 * Counting only sync results (the shape with an obvious `status`) undercounts the population by
 * ~5x and — because sync agents cannot stall on a background child — would have reported a 0%
 * stall rate. That is the measurement trap this header exists to pin.
 *
 * WHAT A STALL IS
 * ---------------
 * The harness note inside every task-notification states the mechanism verbatim:
 *   "A task-notification fires each time this agent stops with no live background children of
 *    its own. The user can send it another message and resume it..."
 * So an agent that starts a background job and then ends its turn is reported to the orchestrator
 * as `<status>completed</status>` while its actual final text says it is waiting. The status field
 * is therefore USELESS for detecting a stall — the signal is the shape of `<result>`.
 * `classifyEnding()` keys on that text, never on `status` alone.
 *
 * THE FIRING LOG IS A DIFFERENT DENOMINATOR — DO NOT COMPARE IT TO THE STALL RATE (plan 3849)
 * -------------------------------------------------------------------------------------------
 * `scripts/hooks/subagent-backgrounding-guard.mjs` appends one line per firing to
 * `~/.claude/session-state/subagent-backgrounding-guard-firings.log` — this module reads that
 * TEXT (never the guard's own code; the guard is do-not-touch) and reports it next to the stall
 * rate, split teammate-vs-plain-vs-workflow (see `parseFiringLog` / `splitFirings` below). That
 * split exists to PREVENT a comparison, not to enable one: the guard's firing log counts every
 * PreToolUse call the guard evaluates, including calls made from inside a long-lived named
 * teammate, while the stall census above deliberately EXCLUDES teammates from its population
 * (see "THE THREE DISPATCH MODES" — a teammate is resumable by design and has no single ending,
 * so a stall rate is undefined for it). The 2026-09-09 plan-3110 report measurement found 287 of
 * 388 firings (74%) naming a teammate — so "firings flat while the stall rate falls" is not a
 * contradiction to be explained, it is two differently-scoped counts moving independently. The
 * guard is NOT graded on teammates, and nothing here computes or should ever compute a rate for
 * them — only raw counts. Full context: `output/reports/2026-08-11-subagent-stall-rate-plan-3110.md`
 * § "The firing log — the second signal, and it does not agree".
 *
 * Usage:
 *   node scripts/coord/measure-subagent-endings.mjs --out <dir> [--root <projectsDir>] [--since YYYY-MM-DD]
 *   node scripts/coord/measure-subagent-endings.mjs --out <dir> --dump-endings   # writes endings.jsonl for hand-labelling
 *   node scripts/coord/measure-subagent-endings.mjs --out <dir> --firing-log <path>  # override the guard's firing log
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';

// ---------------------------------------------------------------------------
// Pure helpers (exported for scripts/coord/measure-subagent-endings.test.mjs)
// ---------------------------------------------------------------------------

/** Flatten a transcript message's content blocks to plain text. */
export function messageText(message) {
  const c = message?.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((b) => (typeof b.text === 'string' ? b.text : '')).join('\n');
  return '';
}

/**
 * Every string anywhere in a transcript record that contains a task-notification.
 *
 * Reading only `message.content` is WRONG and was the shipped bug: the harness also writes the
 * same payload into `queue-operation` records (`.content`) and `attachment` records
 * (`.attachment.prompt`), neither of which has a `message` at all. Measured over the corpus:
 * 662 agent endings were reachable through `message.content`, 979 through the other records, and
 * **317 existed ONLY outside it** — silently absent from the first census. Walk the whole record.
 */
export function notificationTexts(record) {
  const out = [];
  const seen = new Set();
  const walk = (v) => {
    if (typeof v === 'string') {
      if (v.includes('<task-notification>') && !seen.has(v)) {
        seen.add(v);
        out.push(v);
      }
      return;
    }
    if (Array.isArray(v)) {
      for (const x of v) walk(x);
      return;
    }
    if (v && typeof v === 'object') for (const k of Object.keys(v)) walk(v[k]);
  };
  walk(record);
  return out;
}

function innerTag(block, name) {
  const open = `<${name}>`;
  const close = `</${name}>`;
  const i = block.indexOf(open);
  if (i === -1) return null;
  const j = block.indexOf(close, i + open.length);
  if (j === -1) return null;
  return block.slice(i + open.length, j);
}

/**
 * Parse every `<task-notification>` block out of a message's text.
 * Task ids are prefixed by kind: `a…` = agent, `b…` = background Bash, `w…` = Workflow.
 */
export function parseNotifications(text) {
  const out = [];
  if (!text || !text.includes('<task-notification>')) return out;
  const re = /<task-notification>([\s\S]*?)<\/task-notification>/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const blk = m[1];
    const usage = innerTag(blk, 'usage') || '';
    const num = (tag) => Number((usage.match(new RegExp(`<${tag}>(\\d+)`)) || [])[1] || 0);
    out.push({
      taskId: innerTag(blk, 'task-id'),
      toolUseId: innerTag(blk, 'tool-use-id'),
      outputFile: innerTag(blk, 'output-file'),
      status: innerTag(blk, 'status'),
      summary: innerTag(blk, 'summary'),
      result: innerTag(blk, 'result'),
      subagentTokens: num('subagent_tokens'),
      toolUses: num('tool_uses'),
      durationMs: num('duration_ms'),
    });
  }
  return out;
}

/** Which kind of task a notification's task-id refers to. */
export function taskKind(taskId) {
  if (!taskId) return 'unknown';
  if (/^a[0-9a-f]{16}$/.test(taskId)) return 'agent';
  if (/^b[0-9a-z]{8}$/.test(taskId)) return 'bash';
  if (/^w[0-9a-z]{8}$/.test(taskId)) return 'workflow';
  return 'other';
}

/**
 * A stall is TWO things at once, and needs both halves or the regex catches prose about waiting:
 *
 *   DEFERRAL — the agent defers its OWN continuation ("I'll pause here", "waiting on…",
 *              "I'll pick back up", "I'll be notified").
 *   ASYNC    — the thing it defers to is harness async machinery (a background job, a monitor,
 *              a task id, a completion notification).
 *
 * Requiring both is what separates "I'll pause here and wait for the background push" (a stall)
 * from "the spine reached the queue head but did not proceed to merge" (a finding in a report)
 * and from "…the banner remains distinguishable via its redSoft background" (a word collision).
 * Both were real misclassifications during calibration against hand-labelled returns.
 */
// `firstPerson: true` means the phrase can only be the agent talking about ITSELF. The others are
// impersonal and appear in ordinary report prose ("plan 2115 is waiting on 1055"), so inside a
// report-shaped return they only count when they OPEN a line — i.e. they are the closing remark,
// not a clause buried in a finding.
export const DEFERRAL_SIGNATURES = [
  ['ill-pause', /\b(?:I'?ll|I will|I'?m going to)\s+(?:pause|hold|stand by|stop here)\b/i, true],
  ['ill-wait', /\b(?:I'?ll|I will)\s+(?:just\s+)?(?:wait|await)\b/i, true],
  [
    'ill-resume-later',
    /\b(?:I'?ll|I will)\s+(?:pick (?:back )?up|resume|continue|proceed|follow up|report|finaliz\w+|confirm|verify|wrap|provide|send)\b[^.]{0,90}\b(?:once|when|as soon as|after|before|that lands)\b/i,
    true,
  ],
  ['will-be-notified', /\b(?:I'?ll|I will)\s+be\s+notified\b/i, true],
  ['pausing', /\b(?:pausing|standing by|holding here|holding off)\b/i, false],
  ['waiting', /\b(?:waiting|awaiting)\s+(?:on|for)\b/i, false],
  [
    'before-continuing',
    /\bbefore\s+(?:continuing|proceeding|finalizing|committing|sending|moving on)\b/i,
    false,
  ],
  // "Still to do once the background pytest confirms clean: commit and push" — the agent hands
  // its own remaining work back to the orchestrator as a TODO rather than finishing it.
  ['todo-handed-back', /\b(?:still to do|remaining (?:work|steps?) once|left to do)\b/i, false],
];

export const ASYNC_OBJECT =
  /\b(?:background(?:ed|ing)?|async|notification|notif(?:y|ies|ied)|monitor(?:ing)?|completion|task[- ]?id|task `?[abw][0-9a-z]{8})\b/i;

/** A finished report looks like a report: headings, bullets, or simple bulk. */
function looksLikeReport(text) {
  const lines = text.split('\n').filter((l) => l.trim());
  const structured = lines.filter((l) => /^\s*(#{1,6}\s|[-*]\s|\d+[.)]\s|\|)/.test(l)).length;
  return text.length >= 1500 || structured >= 6;
}

/**
 * Classify one ending.
 *
 * Returns { ending, signal } where ending is one of:
 *   'stalled'  — ended mid-run waiting on something it had backgrounded
 *   'clean'    — returned a substantive report
 *   'refused'  — hit a permission/blocker wall and said so (a legitimate early return, not a stall)
 *   'error'    — the harness reported a non-completed status
 *   'empty'    — completed with no usable result text
 *
 * `status` is deliberately NOT trusted to mean "finished the work" — see the header note.
 */
export function classifyEnding({ status, result }) {
  const text = (result || '').trim();
  if (status && status !== 'completed' && status !== 'success') {
    return { ending: 'error', signal: `status=${status}` };
  }
  if (!text) return { ending: 'empty', signal: 'no-result-text' };

  // A refusal/blocker report is an early return, but it is a REPORT — the orchestrator learns
  // something and the agent is done. Classify it separately so it cannot inflate the stall rate.
  const refusal =
    /\b(?:unable to complete|cannot complete|can'?t complete|permission restrictions|blocked by|I do not have (?:permission|access)|STOP(?:PED)?[ -]|out of scope)\b/i;

  // Only the END of the return can show a stall: an agent that mentions waiting mid-report and
  // then finishes the report did not stall. A long report gets a TIGHTER window — its deferral
  // must be the closing sentence — because report prose legitimately says things like "plan 2115
  // is waiting on 1055", which read as a stall in a 600-char window (a real calibration miss).
  const isReport = looksLikeReport(text);
  const tail = isReport ? text.slice(-200) : text.slice(-600);
  if (ASYNC_OBJECT.test(tail)) {
    // The closing line, with any bullet/dash marker stripped.
    const lines = tail.split('\n').filter((l) => l.trim());
    const closing = (lines[lines.length - 1] || '').replace(/^\s*(?:[-*>]|\d+[.)])\s*/, '');
    for (const [name, re, firstPerson] of DEFERRAL_SIGNATURES) {
      if (!re.test(tail)) continue;
      if (isReport && !firstPerson) {
        // An impersonal phrase inside a report only counts when the closing line OPENS with it
        // ("Waiting for the monitor notification…"). Mid-sentence it is almost always describing
        // something else — "Plan 2115 is doubly gated (waiting on 1055/1541)" is a finding, not a
        // stall, and that exact return was misclassified before this guard existed.
        const m = re.exec(closing);
        if (!m || m.index !== 0) continue;
      }
      return { ending: 'stalled', signal: name };
    }
  }
  // A refusal is a refusal whether or not it is written with headings — models routinely format
  // one as a short structured note. Only the OPENING is inspected, so a long report that merely
  // discusses something being blocked is not caught.
  if (refusal.test(text.slice(0, 400))) {
    return { ending: 'refused', signal: 'refusal-or-blocker' };
  }
  return { ending: 'clean', signal: looksLikeReport(text) ? 'report-shape' : 'short-answer' };
}

/**
 * Does the dispatch PROMPT tell the worker to background something, or forbid it?
 * This is the orchestrator-side half of the rule conflict plan 3110 is about.
 */
export function classifyPromptBackgroundRule(prompt) {
  const p = prompt || '';
  const forbids =
    /\b(?:foreground[- ]only|never (?:use )?run_in_background|do not background|no background|never background)\b/i.test(
      p,
    );
  const mandates =
    /\brun_in_background\s*:?\s*true\b|\bbackground(?:ed)? (?:the )?push\b|\bpush .{0,40}background\b/i.test(
      p,
    );
  const mentionsPush = /\bgit push\b|\bpush (?:to|the branch|your work)\b|\bpush-queue\b/i.test(p);
  const commitLast =
    /\bcommit\b[^.]{0,140}\b(?:before (?:you )?(?:report|return|stop|yield)|as your (?:last|final) action|last thing you do)\b/i.test(
      p,
    ) ||
    /\b(?:leave|leaving|leaves) the (?:working )?tree clean\b/i.test(p) ||
    /\bcommits? WIP\b/i.test(p);
  if (forbids && mandates) return { rule: 'conflicting', mentionsPush, commitLast };
  if (forbids) return { rule: 'foreground-only', mentionsPush, commitLast };
  if (mandates) return { rule: 'background-mandated', mentionsPush, commitLast };
  return { rule: 'unstated', mentionsPush, commitLast };
}

/**
 * Scan one transcript file's text. Returns { dispatches, endings } rows.
 * `meta` supplies { project, sessionFile } for provenance.
 */
export function scanTranscript(text, meta = {}) {
  const dispatches = [];
  const endings = [];
  const lines = text.split('\n');
  let idx = -1;
  for (const line of lines) {
    idx++;
    if (!line) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    // How much of the session came AFTER this record. A dispatch with no ending that sits at the
    // very end of its transcript was simply still in flight when the session stopped; one with
    // hundreds of records after it genuinely never reported back.
    const recordsAfter = lines.length - idx - 1;
    const base = {
      ...meta,
      ts: o.timestamp || null,
      cwd: o.cwd || null,
      branch: o.gitBranch || null,
      recordsAfter,
    };
    const content = o.message?.content;
    if (Array.isArray(content)) {
      for (const b of content) {
        if (b.type === 'tool_use' && (b.name === 'Agent' || b.name === 'Task')) {
          const i = b.input || {};
          dispatches.push({
            ...base,
            toolUseId: b.id,
            tool: b.name,
            requestedBackground: i.run_in_background === true,
            backgroundExplicit: typeof i.run_in_background === 'boolean',
            model: i.model || null,
            agentType: i.subagent_type || null,
            teammateName: i.name || null,
            isolation: i.isolation || null,
            description: i.description || null,
            promptChars: (i.prompt || '').length,
            promptRule: classifyPromptBackgroundRule(i.prompt),
          });
        }
        if (b.type === 'tool_result') {
          const tur = o.toolUseResult;
          if (!tur || typeof tur !== 'object') continue;
          if (tur.agentType && typeof tur.totalDurationMs === 'number') {
            const rt = Array.isArray(tur.content)
              ? tur.content.map((x) => x.text || '').join('\n')
              : typeof tur.content === 'string'
                ? tur.content
                : '';
            endings.push({
              ...base,
              mode: 'sync',
              toolUseId: b.tool_use_id,
              agentId: tur.agentId || null,
              status: tur.status || null,
              result: rt,
              durationMs: tur.totalDurationMs || 0,
              toolUses: tur.totalToolUseCount || 0,
              tokens: tur.totalTokens || 0,
            });
          } else if (tur.isAsync === true) {
            dispatches.push({
              ...base,
              link: true,
              toolUseId: b.tool_use_id,
              agentId: tur.agentId || null,
              launchedAsync: true,
              outputFile: tur.outputFile || null,
            });
          } else if (tur.status === 'teammate_spawned') {
            dispatches.push({
              ...base,
              link: true,
              toolUseId: b.tool_use_id,
              agentId: tur.agent_id || null,
              spawnedTeammate: true,
            });
          }
        }
      }
    }
    for (const n of notificationTexts(o).flatMap(parseNotifications)) {
      if (taskKind(n.taskId) !== 'agent') continue;
      endings.push({
        ...base,
        mode: 'async',
        toolUseId: n.toolUseId,
        agentId: n.taskId,
        status: n.status,
        summary: n.summary,
        result: n.result || '',
        durationMs: n.durationMs,
        toolUses: n.toolUses,
        tokens: n.subagentTokens,
      });
    }
  }
  return { dispatches, endings };
}

/**
 * Join endings onto their dispatch (by tool_use_id) and classify each.
 * An async agent can notify more than once for the same task-id (the harness note says so);
 * only the LAST notification per (toolUseId) is the agent's real ending — earlier ones are
 * intermediate stops it was resumed from. Both counts are returned.
 */
export function joinAndClassify(dispatchRows, endingRows) {
  const byId = new Map();
  for (const d of dispatchRows) {
    if (!d.toolUseId) continue;
    const prev = byId.get(d.toolUseId) || {};
    byId.set(d.toolUseId, { ...prev, ...d });
  }
  const endingsById = new Map();
  const seenEnding = new Set();
  for (const e of endingRows) {
    if (!e.toolUseId) continue;
    // The SAME notification is written into several record types (message content, the
    // queue-operation copy, the attachment copy). Identical result text for the same dispatch is
    // one ending delivered three times, not three endings — a genuine re-notification after a
    // resume carries different text, so dedupe on the text and keep those.
    const key = `${e.toolUseId}\0${e.result || ''}`;
    if (seenEnding.has(key)) continue;
    seenEnding.add(key);
    const list = endingsById.get(e.toolUseId) || [];
    list.push(e);
    endingsById.set(e.toolUseId, list);
  }
  const rows = [];
  for (const [toolUseId, d] of byId) {
    if (d.link && !d.tool) continue; // async-launch/teammate link rows with no matching tool_use
    // Mode comes from the RESULT record, which is authoritative, not from the requested
    // run_in_background flag: the flag defaults to background when omitted, and a `name:` input
    // turns the same call into a long-lived teammate instead of a dispatch-and-return.
    d.dispatchMode =
      d.spawnedTeammate || d.teammateName ? 'teammate' : d.launchedAsync ? 'async' : 'sync';
    const list = (endingsById.get(toolUseId) || []).sort((a, b) =>
      String(a.ts).localeCompare(String(b.ts)),
    );
    const last = list[list.length - 1];
    if (!last) {
      // In flight when the session stopped vs. genuinely never reported back.
      const inFlight = (d.recordsAfter ?? 0) <= 40;
      rows.push({
        ...d,
        ending: inFlight ? 'in-flight-at-session-end' : 'ending-never-recorded',
        signal: inFlight
          ? `only ${d.recordsAfter} records after dispatch`
          : `${d.recordsAfter} records after dispatch, no notification`,
        notifications: 0,
      });
      continue;
    }
    const cls = classifyEnding(last);
    const intermediateStalls = list
      .slice(0, -1)
      .filter((e) => classifyEnding(e).ending === 'stalled').length;
    rows.push({
      ...d,
      mode: last.mode,
      status: last.status,
      durationMs: last.durationMs,
      toolUses: last.toolUses,
      tokens: last.tokens,
      resultChars: (last.result || '').length,
      resultTail: (last.result || '').slice(-400),
      notifications: list.length,
      intermediateStalls,
      ...cls,
    });
  }
  return rows;
}

/**
 * Read a subagent's OWN transcript and describe what it did and how it stopped.
 *
 * Two things only this file can answer, and both are load-bearing for plan 3110:
 *   - the agent's real last words when the parent never got a notification;
 *   - whether the agent itself started a background job (the hypothesised stall cause) and
 *     whether it committed its work before stopping (whether the stall was expensive).
 */
export function summariseAgentTranscript(text) {
  const out = {
    toolUses: 0,
    backgroundedBash: 0,
    usedMonitor: 0,
    backgroundedAgents: 0,
    edits: 0,
    gitCommits: 0,
    gitPushes: 0,
    backgroundedPush: 0,
    lastAssistantText: '',
    lastToolName: null,
    lastToolBackgrounded: false,
  };
  for (const line of text.split('\n')) {
    if (!line) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    const c = o.message?.content;
    if (!Array.isArray(c)) continue;
    if (o.message?.role === 'assistant') {
      const t = messageText(o.message).trim();
      if (t) out.lastAssistantText = t;
    }
    for (const b of c) {
      if (b.type !== 'tool_use') continue;
      out.toolUses++;
      out.lastToolName = b.name;
      const bg = b.input?.run_in_background === true;
      out.lastToolBackgrounded = bg;
      if (b.name === 'Monitor') out.usedMonitor++;
      // A nested Agent dispatch is a background child like any other: three calibration stalls
      // were agents waiting on a sub-agent ("the review fork is running in the background"),
      // not on a Bash job.
      if ((b.name === 'Agent' || b.name === 'Task') && b.input?.run_in_background !== false)
        out.backgroundedAgents++;
      if (b.name === 'Edit' || b.name === 'Write' || b.name === 'NotebookEdit') out.edits++;
      if (b.name === 'Bash' || b.name === 'PowerShell') {
        const cmd = String(b.input?.command || '');
        if (bg) out.backgroundedBash++;
        if (/\bgit\s+(?:-C\s+\S+\s+)?commit\b/.test(cmd)) out.gitCommits++;
        if (/\bgit\s+(?:-C\s+\S+\s+)?push\b/.test(cmd)) {
          out.gitPushes++;
          if (bg) out.backgroundedPush++;
        }
      }
    }
  }
  return out;
}

/** Index every surviving subagent transcript by agent id, across both storage locations. */
export function indexAgentTranscripts(roots) {
  const idx = new Map();
  const walk = (dir, depth) => {
    let ents;
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (depth < 3) walk(p, depth + 1);
      } else if (e.isFile()) {
        const m =
          e.name.match(/^agent-([0-9a-f]+)\.jsonl$/) || e.name.match(/^(a[0-9a-f]{16})\.output$/);
        if (m && !idx.has(m[1])) idx.set(m[1], p);
      }
    }
  };
  for (const r of roots) walk(r, 0);
  return idx;
}

/** Cross-tabulate ending against a row property. */
export function crossTab(rows, keyFn) {
  const table = new Map();
  for (const r of rows) {
    const k = String(keyFn(r));
    const cell = table.get(k) || {};
    cell[r.ending] = (cell[r.ending] || 0) + 1;
    cell.total = (cell.total || 0) + 1;
    table.set(k, cell);
  }
  return table;
}

// ---------------------------------------------------------------------------
// The guard's firing log (plan 3849) — read-time only, the guard itself is do-not-touch.
// See the module header's "THE FIRING LOG IS A DIFFERENT DENOMINATOR" note before reading
// these as anything comparable to the stall rate above.
// ---------------------------------------------------------------------------

/**
 * The harness's stock, no-name-given agent types — the discriminator between "this call
 * came from a worker running under one of the harness's built-in shapes" and "this call
 * came from a worker somebody gave a NAME to" (a teammate). Kept as a short explicit
 * allowlist, not a heuristic, because a silently-drifting guess here would misclassify the
 * exact number the 2026-09-09 plan-3110 report pinned (287 teammates / 97 plain agent
 * types / 4 Workflow subagents out of 388 firings) — see that report's "The firing log —
 * the second signal, and it does not agree".
 *
 * The set is the harness's STOCK agent-type roster, not just the one type this repo's own
 * dispatch prompts pass. Seeding it with `general-purpose` alone (the shipped first cut,
 * caught by the plan-3849 review) counted every `Explore`, `Plan` or `claude` dispatch as a
 * named teammate — inflating precisely the number this split exists to report honestly.
 * Extend it deliberately, one literal at a time, never by pattern.
 */
export const BUILTIN_AGENT_TYPES = new Set([
  'general-purpose',
  'claude',
  'Explore',
  'Plan',
  'claude-code-guide',
  'statusline-setup',
  // Called out by name in the Agent tool's own schema ("Ignored for subagent_type:
  // 'fork' — forks always inherit the parent model"), so a no-name fork dispatch is a
  // stock type, not somebody's teammate. PROVENANCE: the schema's `subagent_type`, not a
  // captured `agent_type` payload — the guard logs `agent_type`, and no committed probe
  // carries a fork row. Listing it is the safe direction (a stock type read as a teammate
  // inflates the teammate count, which is the number being reported); if a captured
  // payload ever shows `agent_type` differs for forks, correct it here.
  'fork',
]);

// A subagent the Workflow tool itself spins up — the report's "4 a Workflow subagent".
// UNVERIFIED SHAPE: the firing log persists only `patternKey` and `agent_type`, never the
// originating tool, so these literals are inferred from the report's tally and not proven
// against a captured payload. EXACT literals, never a prefix: the first cut matched
// `/^workflow\b/i`, which moved any teammate someone had named "workflow-…" out of the
// teammate count — the one number this split exists to report. An exact set fails the safe
// way instead: an unrecognised Workflow type lands in `teammate` and shows up as a
// suspiciously empty `workflow` count, rather than silently eating teammate rows.
// Matched case-SENSITIVELY, like the stock roster above — case-folding one bucket and not
// the other would make `WORKFLOW` a Workflow subagent while `EXPLORE` stayed a teammate.
const WORKFLOW_AGENT_TYPES = new Set(['workflow', 'workflow-subagent']);

/**
 * Classify one firing log's third field (the calling subagent's `agent_type`, written by
 * the guard's `logFiring` as `agentType || '-'`). Pure — never trust it to also mean
 * "healthy"; it says only which of the three populations this firing came from.
 *   'dash'     — the guard had no agent_type to log (the `-` placeholder)
 *   'plain'    — one of BUILTIN_AGENT_TYPES
 *   'workflow' — the Workflow-subagent shape
 *   'teammate' — everything else: a name someone gave the worker
 */
export function classifyFiringAgentField(field) {
  const v = (field ?? '').trim();
  if (!v || v === '-') return 'dash';
  if (BUILTIN_AGENT_TYPES.has(v)) return 'plain';
  if (WORKFLOW_AGENT_TYPES.has(v)) return 'workflow';
  return 'teammate';
}

// One firing line, as `logFiring` writes it: `<ISO timestamp> <patternKey> <agentField>`.
// The agent field is everything after the second space (a name is not expected to contain
// whitespace, but this does not assume that — it just never splits the tail further).
const FIRING_LINE_RE = /^(\S+)\s+(\S+)\s+(\S.*)$/;

/**
 * Could `logFiring` have written this timestamp? It writes `new Date().toISOString()` and
 * nothing else, so the exact test is a ROUND TRIP: parse it and re-serialise, and require
 * the result to be byte-identical to what was read.
 *
 * Neither cheaper check survives on its own (both were tried, both were caught by review):
 * `Date.parse` alone accepts "March 3, 2026" and bare "2026-08-12", so a line of prose whose
 * first word was date-ish got admitted as a real firing with a nonsense pattern key; a shape
 * regex alone accepts month 13, hour 99, and — the case that makes the round trip necessary
 * — "2026-02-30T00:00:00.000Z", which `Date` silently ROLLS OVER to March 2 rather than
 * rejecting. The round trip rejects all three, and needs no second predicate beside it.
 */
function isFiringTimestamp(ts) {
  const d = new Date(ts);
  return !Number.isNaN(d.getTime()) && d.toISOString() === ts;
}

/**
 * Parse the firing log's TEXT into rows. Malformed lines (a truncated write, a stray
 * blank line, a line missing a field) are skipped rather than thrown on — a best-effort
 * append log is exactly the kind of file that can be caught mid-write, and one bad line
 * must not sink the whole read.
 */
export function parseFiringLog(text) {
  const rows = [];
  for (const raw of (text || '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const m = FIRING_LINE_RE.exec(line);
    if (!m) continue;
    const [, ts, patternKey, agentField] = m;
    // A genuine firing line's first field is an ISO timestamp `logFiring` wrote with
    // `Date.toISOString()`. Requiring that exact shape is what lets a line that merely
    // LOOKS like three whitespace-separated fields ("not a real log line") be told apart
    // from an actual firing rather than misread as one with a nonsense pattern key.
    if (!isFiringTimestamp(ts)) continue;
    rows.push({ ts, patternKey, agentField, kind: classifyFiringAgentField(agentField) });
  }
  return rows;
}

/**
 * Scope firing rows to the same `--since` window the stall census uses. Without this the
 * one summary carried two different windows side by side — a `--since`-scoped census next
 * to an all-time firing count — which is the exact denominator confusion the module header
 * exists to prevent (plan-3849 review, four independent findings). `since` is compared as a
 * string prefix, the same way the census compares its own `ts` values.
 */
export function filterFiringsSince(rows, since) {
  if (!since) return rows;
  return rows.filter((r) => (r.ts || '') >= since);
}

/**
 * Tally parsed firing rows into the teammate/plain/workflow/dash split plus a per-pattern-key
 * breakdown. Never computes a rate — see the module header; a rate needs a denominator this
 * log does not have.
 */
export function splitFirings(rows) {
  const byKey = {};
  let teammate = 0;
  let plain = 0;
  let workflow = 0;
  let dash = 0;
  for (const r of rows) {
    byKey[r.patternKey] = (byKey[r.patternKey] || 0) + 1;
    if (r.kind === 'teammate') teammate++;
    else if (r.kind === 'plain') plain++;
    else if (r.kind === 'workflow') workflow++;
    else dash++;
  }
  return { total: rows.length, byKey, teammate, plain, workflow, dash };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

/**
 * The path the guard actually writes to, resolved the way the guard's own `logFiring`
 * resolves it: `SUBAGENT_BACKGROUNDING_GUARD_LOG` first, then the homedir default. The
 * guard's `FIRING_LOG` constant is not imported — importing that module would pull its
 * whole loader-common dependency chain in for one string, and the guard file is
 * do-not-touch. Honouring the env override is not optional polish: a test run or a probe
 * that redirects the guard's writes would otherwise be measured against the untouched
 * machine log (plan-3849 review, three findings on this duplication).
 */
export function defaultFiringLogPath(env = process.env) {
  return (
    env.SUBAGENT_BACKGROUNDING_GUARD_LOG ||
    path.join(os.homedir(), '.claude', 'session-state', 'subagent-backgrounding-guard-firings.log')
  );
}

function parseArgs(argv) {
  const a = {
    root: path.join(os.homedir(), '.claude', 'projects'),
    out: null,
    since: null,
    dumpEndings: false,
    firingLog: defaultFiringLogPath(),
  };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    if (v === '--root') a.root = argv[++i];
    else if (v === '--out') a.out = argv[++i];
    else if (v === '--since') a.since = argv[++i];
    else if (v === '--dump-endings') a.dumpEndings = true;
    else if (v === '--firing-log') a.firingLog = argv[++i];
  }
  return a;
}

function listTranscripts(root) {
  const files = [];
  let dirs;
  try {
    dirs = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return files;
  }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const p = path.join(root, d.name);
    let ents;
    try {
      ents = fs.readdirSync(p, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of ents) {
      if (e.isFile() && e.name.endsWith('.jsonl')) {
        files.push({
          project: d.name,
          sessionFile: e.name.replace(/\.jsonl$/, ''),
          full: path.join(p, e.name),
        });
      }
    }
  }
  return files;
}

export function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.out) {
    console.error(
      'usage: measure-subagent-endings.mjs --out <dir> [--root <projectsDir>] [--since YYYY-MM-DD]',
    );
    process.exit(2);
  }
  fs.mkdirSync(args.out, { recursive: true });
  let files = listTranscripts(args.root);
  if (args.since) {
    // Skip files that cannot possibly hold an in-window record before reading 6.6 GB. Safe
    // because a transcript containing a record at time T has mtime >= T. The authoritative
    // per-row filter still runs after the join, where a dispatch's own timestamp is known.
    const cutoff = Date.parse(args.since);
    if (!Number.isNaN(cutoff)) {
      files = files.filter((f) => {
        try {
          return fs.statSync(f.full).mtimeMs >= cutoff;
        } catch {
          return true;
        }
      });
    }
  }
  const allDispatches = [];
  const allEndings = [];
  let scanned = 0;
  const unreadable = [];
  for (const f of files) {
    let txt;
    try {
      txt = fs.readFileSync(f.full, 'utf8');
    } catch (err) {
      // A census that silently drops files it could not open is not a census. Count them and
      // surface the count in the summary, so a partial sweep can never read as a complete one.
      unreadable.push({ file: f.full, error: String(err?.code || err?.message || err) });
      continue;
    }
    if (!txt.includes('"Agent"') && !txt.includes('"Task"') && !txt.includes('<task-notification>'))
      continue;
    scanned++;
    const { dispatches, endings } = scanTranscript(txt, {
      project: f.project,
      sessionFile: f.sessionFile,
    });
    allDispatches.push(...dispatches);
    allEndings.push(...endings);
  }
  let rows = joinAndClassify(allDispatches, allEndings);
  if (args.since) rows = rows.filter((r) => (r.ts || '') >= args.since);

  // Enrich from each agent's own transcript: closes the "no notification was ever written"
  // hole, and supplies the did-it-background-something axis the hypothesis is tested on.
  const idx = indexAgentTranscripts([
    args.root,
    path.join(process.env.TEMP || process.env.TMP || os.tmpdir(), 'claude'),
  ]);
  let enriched = 0;
  for (const r of rows) {
    const f = r.agentId && idx.get(r.agentId);
    if (!f) continue;
    let t;
    try {
      t = fs.readFileSync(f, 'utf8');
    } catch {
      continue;
    }
    const s = summariseAgentTranscript(t);
    enriched++;
    r.agentTranscript = true;
    r.selfBackgrounded = s.backgroundedBash > 0 || s.usedMonitor > 0 || s.backgroundedAgents > 0;
    r.backgroundedBash = s.backgroundedBash;
    r.usedMonitor = s.usedMonitor;
    r.backgroundedAgents = s.backgroundedAgents;
    r.selfEdits = s.edits;
    r.gitCommits = s.gitCommits;
    r.gitPushes = s.gitPushes;
    r.backgroundedPush = s.backgroundedPush;
    r.agentToolUses = s.toolUses;
    r.lastToolName = s.lastToolName;
    // Uncommitted-work proxy: it edited files and never committed, so whoever inherits the tree
    // inherits a dirty one. That is the cost side of a stall.
    r.leftWorkUncommitted = s.edits > 0 && s.gitCommits === 0;
    if (r.ending === 'ending-never-recorded' || r.ending === 'in-flight-at-session-end') {
      const cls = classifyEnding({ status: 'completed', result: s.lastAssistantText });
      r.ending = cls.ending === 'clean' && !s.lastAssistantText ? 'empty' : cls.ending;
      r.signal = cls.signal + ' (from agent transcript)';
      r.endingSource = 'agent-transcript';
      r.resultChars = s.lastAssistantText.length;
      r.resultTail = s.lastAssistantText.slice(-400);
    } else {
      r.endingSource = 'parent-notification';
    }
  }

  fs.writeFileSync(
    path.join(args.out, 'dispatches.jsonl'),
    rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
  );
  if (args.dumpEndings) {
    // Same window as dispatches.jsonl — a hand-labelling dump that silently spans a wider window
    // than the run it belongs to invites labelling rows that are not in the reported population.
    const dumped = args.since ? allEndings.filter((e) => (e.ts || '') >= args.since) : allEndings;
    fs.writeFileSync(
      path.join(args.out, 'endings.jsonl'),
      dumped.map((e) => JSON.stringify(e)).join('\n') + '\n',
    );
  }

  const counts = {};
  for (const r of rows) counts[r.ending] = (counts[r.ending] || 0) + 1;
  // The headline rate is over DISPATCH-AND-RETURN runs only. A teammate reports through repeated
  // `<teammate-message>` blocks and is resumed by design, so it has no single ending and cannot be
  // scored; folding teammates into the denominator silently halves the rate. Runs whose ending is
  // recoverable from nowhere are excluded from both sides rather than counted as clean.
  const UNKNOWN = new Set(['ending-never-recorded', 'in-flight-at-session-end']);
  const population = rows.filter((r) => r.dispatchMode !== 'teammate' && !UNKNOWN.has(r.ending));
  const popCounts = {};
  for (const r of population) popCounts[r.ending] = (popCounts[r.ending] || 0) + 1;
  const stamps = rows
    .map((r) => r.ts)
    .filter(Boolean)
    .sort();

  // The guard's firing log, read at report time (never mutated, never graded as a rate —
  // see the module header). A missing or unreadable log is not an error: the stall census
  // above is the primary measurement and must still run with no firing-log data at all.
  let firingLogText = null;
  let firingLogRead = false;
  try {
    firingLogText = fs.readFileSync(args.firingLog, 'utf8');
    firingLogRead = true;
  } catch {
    firingLogText = null;
  }
  // Scoped to the SAME `--since` window as the census above — otherwise one summary would
  // report a windowed stall rate beside an all-time firing count.
  const firingSplit = splitFirings(
    filterFiringsSince(firingLogText ? parseFiringLog(firingLogText) : [], args.since),
  );
  const firings = {
    ...firingSplit,
    logPath: args.firingLog,
    logRead: firingLogRead,
    since: args.since || null,
  };

  const summary = {
    scannedFiles: scanned,
    unreadableFiles: unreadable.length,
    enrichedFromAgentTranscript: enriched,
    totalFiles: files.length,
    allDispatches: rows.length,
    teammatesExcluded: rows.filter((r) => r.dispatchMode === 'teammate').length,
    unknownEndingExcluded: rows.filter(
      (r) => r.dispatchMode !== 'teammate' && UNKNOWN.has(r.ending),
    ).length,
    population: population.length,
    window: { from: stamps[0] || null, to: stamps[stamps.length - 1] || null },
    endings: popCounts,
    allEndings: counts,
    stallRate: population.length
      ? +(100 * ((popCounts.stalled || 0) / population.length)).toFixed(2)
      : 0,
    // Different denominator, different population — see the module header's "THE FIRING
    // LOG IS A DIFFERENT DENOMINATOR" note. No rate is ever computed here on purpose.
    firings,
  };
  if (unreadable.length) {
    fs.writeFileSync(path.join(args.out, 'unreadable.json'), JSON.stringify(unreadable, null, 2));
  }
  fs.writeFileSync(path.join(args.out, 'summary.json'), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
}

// Windows-safe entrypoint check: pathToFileURL normalises the drive-letter form
// (`file:///C:/…`), which a hand-built `file://${path}` never matches.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
