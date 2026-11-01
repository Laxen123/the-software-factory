#!/usr/bin/env node
// scripts/hooks/wiki-loaders-stop.mjs — Stop hook (plan 1153).
//
// The ASSISTANT-side twin of the UserPromptSubmit subject loaders registered by
// the project. Those hooks only see the USER's
// prompt; when CLAUDE introduces a subject the user never named, their page never
// loads. This Stop hook closes that gap: it reads Claude's own message for the turn
// and runs the SAME matchers, so an assistant mention injects the page too.
//
// Design (per operator, 2026-06-29):
//   - One driver, all four loaders. It calls each loader's exported selectFresh()
//     (the same match → fresh → cap → MARK path the prompt-side main() uses), so the
//     matching logic has ONE source and cannot drift, and the SHARED per-session
//     markers mean a subject injected by EITHER side never re-injects.
//   - PER-SUBJECT ONCE (not a global cap): every distinct subject stop-injects at
//     most once per CONTEXT (the session, or a dispatched sub-agent — plan 2883); a
//     brand-new subject in a later turn can trigger its own
//     reopen. No global session sentinel.
//   - BATCH: all fresh matches across all four loaders for ONE assistant message are
//     emitted in a SINGLE `decision:"block"` reopen (one turn-reopen, not one per
//     subject or per loader), under ONE compact header (the four verbose per-loader
//     preambles would bloat the context).
//   - POINTERS, not bodies (plan 1330): a block reason renders VISIBLY in the chat
//     (Stop hooks have no hidden additionalContext channel), so file-backed pages are
//     injected as one-line "Read <path>" pointers; only the path-less special-subject
//     banners stay inline. See renderReason for the full rationale.
//   - LOOP-SAFE: selectFresh marks each subject as it is collected and collectAll's unmark
//     releases only the budget-overflow ones, so the reopened
//     turn's continuation cannot re-trigger the demanded subjects; only a genuinely new
//     fresh subject reopens again — a finite, bounded set per session.
//   - FAIL-SAFE on no session id: without a session id we cannot dedupe, and a
//     stop-block that can't dedupe would reopen the turn every time → an infinite
//     loop. So with no session id we do NOTHING (the prompt-side loaders fail OPEN by
//     injecting every time, which is safe; the Stop side must fail CLOSED).
//   - FAILS OPEN + SILENT otherwise: bad/missing stdin, an unparseable payload, or a
//     single loader throwing never blocks the turn (empty stdout, exit 0).
//
// collectAll (takes the resolved loader list) / resolveStopLoaders / renderReason are exported
// for unit tests; main() runs only when the file is invoked directly.

import { readFileSync, readdirSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import {
  readStdin,
  lastAssistantText,
  emitStopBlock,
  parseSessionId,
  parseContextId,
  parseAgentId,
  seedCodexWikiContextMarkers,
  isHeadlessInvocation,
  markerDirFor,
  alreadyInjected,
  markInjected,
  OPT_IN_ROOTS,
  ALL_CACHE_ROOTS,
  PROMPT_SEND_BUDGET,
} from './lib/loader-common.mjs';
import { headReadLimit } from '../coord/wiki-fold.mjs';
import { loadPromptLoaders } from './prompt-wiki-dispatch.mjs';

// The loaders come from the UserPromptSubmit registry (plan 5364: this hook used to hard-code the
// same list), in registry order, filtered to the entries
// exporting the Stop-driver contract (`selectFresh` + `toStopEntries`). path-wiki-loader is not
// in that registry: its trigger is a file-touch tool event, not assistant text, so it has no
// Stop-side twin (plan 1254). Each entry's `load` thunk is awaited inside its OWN try, so one
// loader failing to load drops only itself (fail-open per loader); a checkout that ships fewer
// loaders simply yields a shorter list.
export async function resolveStopLoaders(loadRegistry = loadPromptLoaders) {
  const loaders = [];
  let registry = [];
  try {
    registry = await loadRegistry();
  } catch {
    /* registry unreadable → no loaders → the hook does nothing */
  }
  for (const entry of registry) {
    try {
      const mod = await entry.load();
      if (typeof mod?.selectFresh === 'function' && typeof mod?.toStopEntries === 'function') {
        loaders.push(mod);
      }
    } catch {
      /* this loader failed to load: skip it, keep the rest */
    }
  }
  return loaders;
}

// Repo root of the checkout THIS hook runs in (main checkout or worktree) — two levels
// up from scripts/hooks/. Pointer lines resolve entry paths against it so the reopened
// turn can pass them to the Read tool verbatim (Read requires ABSOLUTE paths, and the
// global CLAUDE.md full-paths rule applies to any visible output — 1330 review).
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

// A reply naming this many file-backed subjects gets one optional pointer list instead of a
// Read demand (plan 4403, task 3): a roster of names is not a request to load every page.
export const ROSTER_GUARD = 6;

// Marker files present under every loader root for this context, as a Set of full paths.
function markerSnapshot(sessionId) {
  const seen = new Set();
  for (const root of ALL_CACHE_ROOTS) {
    const dir = markerDirFor(root, sessionId);
    if (!dir) continue;
    try {
      for (const name of readdirSync(dir)) seen.add(join(dir, name));
    } catch {
      /* no marker dir yet */
    }
  }
  return seen;
}

// Run every loader's selectFresh against `text` and flatten to uniform Stop entries
// — { key, label, path } for file-backed pages, { key, label, block } for the
// generated special-subject banners — summing the per-loader `overflow` (matches the prompt-side
// MAX_INJECT cap on the subject loaders, so a turn naming >15 subject pages
// discloses the remainder rather than silently dropping it). selectFresh MARKS what it
// returns (shared markers) as a side effect, so collectAll records, per entry, the marker
// files THAT call created and returns `unmark(entry)`: the caller deletes the markers of
// entries it does not actually demand, so an overflow page can still load on a later reply
// (plan 4403 task 4 — the 2026-09-30 incident spent 18 markers on pages never read). One
// loader throwing is swallowed so it can't sink the others (fail-open per loader).
// Returns { entries, overflow, unmark }.
export function collectAll(text, sessionId, loaders) {
  const entries = [];
  const created = new Map(); // entry -> marker paths this entry's selectFresh call created
  let overflow = 0;
  // One running snapshot: each loader's fresh markers are what appeared since the previous one.
  let before = markerSnapshot(sessionId);
  for (const mod of loaders) {
    try {
      const { shown, overflow: ov } = mod.selectFresh(text, sessionId);
      const after = markerSnapshot(sessionId);
      const prev = before;
      before = after;
      if (shown && shown.length) {
        const fresh = [...after].filter((f) => !prev.has(f));
        for (const entry of mod.toStopEntries(shown)) {
          entries.push(entry);
          created.set(
            entry,
            fresh.filter((f) => f.split(/[\\/]/).pop() === entry.key),
          );
        }
      }
      overflow += ov || 0;
    } catch {
      /* one loader failing must not block the turn or sink the rest */
    }
  }
  const unmark = (entry) => {
    for (const f of created.get(entry) || []) {
      try {
        rmSync(f, { force: true });
      } catch {
        /* best-effort */
      }
    }
  };
  return { entries, overflow, unmark };
}

// Decide what the reopened turn is told to Read. Reads each file-backed page once to learn
// its Read limit (the head lines, capped at PAGE_SEND_CAP bytes) and their byte cost, then:
//   - 6 or more file-backed subjects → ROSTER: every one becomes an optional pointer, none
//     demanded and none marked (markers are spent only for pages actually demanded);
//   - otherwise demand pages in order until `budget` bytes of heads are spent (the first
//     page is always demanded so a reopen always makes progress); the rest are `optional`
//     pointers and are NOT marked.
// Path-less banners stay inline and cost no budget. Returns { demanded, optional, roster }
// where demanded entries carry `headLines` (always a Read limit, null only for an unreadable file).
// The Stop hook's own record of pointers it has already OFFERED (plan 4403 review r2). Separate
// from every loader root on purpose: an offer is not an injection. Registered in OPT_IN_ROOTS so
// the compaction reset clears it with the loader markers. Keys hash the page path, because
// safeMarkerKey's character folding would let `wiki/a/b.md` and `wiki/a_b.md` collide. (dangling-ok: illustrative page paths for a marker-key collision)
export const STOP_OFFERED_ROOT = OPT_IN_ROOTS.wikiStopOffered;
export function offeredKey(path) {
  return createHash('sha256').update(String(path)).digest('hex').slice(0, 32);
}

export function planDemand(entries, { budget = PROMPT_SEND_BUDGET, repoRoot = REPO_ROOT } = {}) {
  const files = entries.filter((e) => e.path);
  const inline = entries.filter((e) => !e.path);
  if (files.length >= ROSTER_GUARD) {
    return { demanded: inline, optional: files, roster: true };
  }
  const demanded = [];
  const optional = [];
  let spent = 0;
  for (const e of files) {
    let info = { lines: null, bytes: 0 };
    try {
      info = headReadLimit(readFileSync(resolve(repoRoot, e.path), 'utf8'), {
        hasFrontmatter: true,
      });
    } catch {
      /* unreadable → no limit, no cost; the reopened Read will report it */
    }
    // A first head line over the cap cannot be cut by a line limit: offer it, never demand it.
    if (info.oversized || (demanded.length > 0 && spent + info.bytes > budget)) {
      optional.push(e);
      continue;
    }
    spent += info.bytes;
    demanded.push({ ...e, headLines: info.lines });
  }
  return { demanded: [...demanded, ...inline], optional, roster: false };
}

// One compact header for the whole batch + Read-POINTERS for file-backed entries,
// full inline blocks only for path-less ones (plan 1330). Rationale: unlike the
// prompt-side loaders (whose additionalContext channel is hidden from the chat view),
// a Stop hook can only feed context back via decision:"block" + reason — and a block
// reason RENDERS VISIBLY in the conversation. Injecting full page bodies here dumped
// multi-KB pages into the operator's transcript on every assistant-side subject
// mention. So a file-backed entry (`path` set) becomes a one-line instruction to Read
// the page; the content then arrives in a collapsed tool result. Entries WITHOUT a
// `path` (the generated special-subject banners, with no file to point at) keep their
// full inline block: they are short and have no readable source.
// HEAD-ONLY (plan 4403): a pointer carries the page's fold line as a Read `limit`, so the
// reopened turn loads the head above the fold, not the whole file (some pages exceed the
// one-Read ceiling, so "in full" could not be obeyed). `optional` entries (past the byte
// budget, or a roster) are listed as pointers the turn may follow, never demanded.
// Marking is the caller's job (collectAll's `unmark` undoes the markers of undemanded entries).
// `overflow` (fresh matches capped out by a loader's MAX_INJECT) is disclosed the same
// way the prompt-side renderInjection/renderBanner do.
// SHORT HEADER (plan 5589): the reason renders visibly in the operator's transcript, so the
// instruction prose is one short line. The labels live on the pointer lines and inline banners.
export function renderReason(entries, overflow = 0, { optional = [], roster = false } = {}) {
  const pointers = entries.filter((e) => e.path);
  const inline = entries.filter((e) => !e.path);
  const header =
    `[wiki stop-loader · automated, not operator]` +
    (pointers.length > 0
      ? ` Read ${pointers.length > 1 ? 'each page' : 'the page'} head below (limit shown).`
      : '') +
    (roster ? ` Many subjects named: pointers below are optional.` : '') +
    ` Fix your reply only if it conflicts; durable learnings go to page + wiki/log.md.` +
    ` Else reply only "📎 reconciled — no corrections".` +
    (overflow > 0 ? ` (${overflow} more matched but were capped.)` : '') +
    '\n';
  const pointerLines = pointers
    .map(
      (e) =>
        `\n- ${e.label} → Read ${resolve(REPO_ROOT, e.path)}` +
        (e.headLines ? ` with limit ${e.headLines}` : ''),
    )
    .join('');
  const optionalLines =
    optional.length > 0
      ? `\n\nOptional (not demanded, read only if relevant):` +
        optional.map((e) => `\n- ${e.label} → ${resolve(REPO_ROOT, e.path)}`).join('')
      : '';
  const blocks = inline.map((e) => `\n${e.block}\n`).join('');
  return header + pointerLines + optionalLines + (pointerLines && blocks ? '\n' : '') + blocks;
}

async function main() {
  const raw = readStdin();
  if (!raw.trim()) return;

  // HEADLESS NO-OP (plan 2785). In a `claude -p` run the final assistant message IS
  // the caller's `result`, so this hook's reopen would REPLACE the structured payload
  // with its reconcile epilogue while the envelope still reports success. Checked
  // AFTER readStdin (not before) so the payload is always drained — a hook that exits
  // without reading its stdin risks an EPIPE on the writer. Rationale + the measured
  // evidence for the `CLAUDE_CODE_ENTRYPOINT` discriminator: loader-common.mjs
  // § Headless guard.
  if (isHeadlessInvocation()) return;

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return; // malformed → fail open
  }

  const parentSessionId = parseSessionId(payload);
  // No session id → cannot dedupe → MUST NOT block (a stop-block without dedup would
  // reopen the turn forever). Fail CLOSED here, unlike the prompt-side fail-OPEN.
  if (!parentSessionId) return;

  // Subagent hooks retain the PARENT's session id (documented for Codex, and measured for
  // Claude sub-agents in plan 2883), so the marker namespace keys on the CONTEXT: session
  // id + agent_id when one is present. Root Stop payloads have no agent_id and keep their
  // byte-identical scope. Single-owned in loader-common — the path-wiki PostToolUse loader
  // needs exactly the same key, and this hook used to hand-roll it.
  const sessionId = parseContextId(payload);

  // A sub-agent Stop payload inherits the PARENT's `transcript_path` (measured, plan 2883),
  // so the fallback read must prefer `agent_transcript_path` when this event came from a
  // dispatched agent — otherwise a worker with no `last_assistant_message` gets reopened
  // over whatever the PARENT last said, about a subject the worker never touched
  // (gpt-review finding 34c5d6).
  const agentTranscriptPath = payload?.agent_transcript_path ?? '';
  // Fail CLOSED for a sub-agent with no transcript of its own: an empty path reads nothing
  // and the turn ends normally, which is strictly better than reopening a worker over the
  // parent's last message.
  // `parseAgentId`, not a raw `payload?.agent_id`: the camelCase fallback the shared reader
  // accepts must reach THIS branch too, or a camelCase sub-agent payload reads the PARENT’s
  // transcript here while `parseContextId` above already keyed on the agent (gpt-review
  // finding 6e857a, plan 3116).
  const agentId = parseAgentId(payload);
  const transcriptPath = agentId
    ? agentTranscriptPath
    : payload?.transcript_path || payload?.transcriptPath || '';
  const text = String(payload?.last_assistant_message || '') || lastAssistantText(transcriptPath);
  if (!text.trim()) return;

  // The Codex Agent PreToolUse adapter embeds a key-only marker beside the wiki
  // context it injected into the task. Recover it from the subagent transcript
  // before matching the final reply so already-loaded pages do not cause a
  // redundant continuation. Transcript parsing is intentionally unnecessary:
  // the marker is format-independent plain text and failures merely re-reconcile.
  if (agentId && agentTranscriptPath) {
    try {
      seedCodexWikiContextMarkers(readFileSync(agentTranscriptPath, 'utf8'), sessionId);
    } catch {
      // Fail open: missing/changed transcript format can only cause a duplicate
      // reconciliation, never suppress a required page.
    }
  }

  const { entries, overflow, unmark } = collectAll(text, sessionId, await resolveStopLoaders());
  if (entries.length === 0) return; // nothing fresh → empty stdout, turn ends normally

  const { demanded, optional: offered, roster } = planDemand(entries);
  // Markers are spent only for pages actually demanded: roster pages and budget overflow are
  // un-marked so a later reply can still load them.
  for (const e of offered) unmark(e);
  // Loop guard for the pages left unmarked: each optional pointer is offered at most once per
  // context, recorded under this hook's OWN root (never a loader marker, so a later prompt can
  // still inject the head). A reopen that would offer nothing new and demand nothing is skipped
  // — otherwise a roster re-listed by the continuation would reopen forever.
  const offeredDir = markerDirFor(STOP_OFFERED_ROOT, sessionId);
  const optional = offered.filter((e) => !alreadyInjected(offeredDir, offeredKey(e.path)));
  if (demanded.length === 0 && optional.length === 0) return;
  for (const e of optional)
    markInjected(offeredDir, offeredKey(e.path), { hook: 'wiki-stop-offered', bytes: 0 });

  const labels = demanded.map((e) => e.label).join(', ');
  const more = optional.length > 0 ? ` (+${optional.length} optional)` : '';
  emitStopBlock(
    renderReason(demanded, overflow, { optional, roster }),
    `📎 wiki stop-loader: loaded ${labels || 'pointers'}${more}${overflow > 0 ? ` (+${overflow} more)` : ''}`,
  );
}

// Run main() only when invoked directly, so importing for tests never reads stdin.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    await main();
  } catch {
    // fail open — a Stop hook must never wedge the turn
  }
  process.exit(0);
}
