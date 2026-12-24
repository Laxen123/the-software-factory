#!/usr/bin/env node
// scripts/hooks/wiki-loaders-stop.mjs — Stop hook (plan 1153, rewired by plan 6111).
//
// The ASSISTANT-side twin of the UserPromptSubmit entry (prompt-wiki-dispatch.mjs). That hook
// only sees the USER's prompt; when CLAUDE introduces a subject the user never named, its page
// never loads. This Stop hook closes that gap: it reads Claude's own message for the turn and asks
// the SAME text sources (the wiki subject index, scripts/hooks/lib/subject-index.mjs), so an
// assistant mention injects the page too.
//
// Design (per operator, 2026-06-29), all of it now the index's `evaluateStop`:
//   - One pipeline, every source. The matching has ONE source and cannot drift from the prompt
//     side, and the shared markers mean a subject injected by EITHER side never re-injects.
//   - PER-SUBJECT ONCE (not a global cap): every distinct subject stop-injects at most once per
//     CONTEXT (the session, or a dispatched sub-agent — plan 2883); a brand-new subject in a later
//     turn can trigger its own reopen. No global session sentinel.
//   - BATCH: all fresh matches across all sources for ONE assistant message are emitted in a
//     SINGLE `decision:"block"` reopen (one turn-reopen, not one per subject or per source), under
//     ONE compact header.
//   - POINTERS, not bodies (plan 1330): a block reason renders VISIBLY in the chat (Stop hooks
//     had no hidden additionalContext channel then; `hookSpecificOutput.additionalContext` exists
//     since and also continues the turn), so file-backed pages are one-line "Read <path>"
//     pointers; only the path-less special-subject banners stay inline. HEAD-ONLY (plan 4403): a
//     pointer carries the page's fold line as a Read `limit`. Six or more file-backed subjects
//     (ROSTER_GUARD) become optional pointers. Optional pointers never reopen a turn by themselves
//     (plan 8632): they are listed, once per context, only beside a demanded page or an inline
//     banner. SHORT HEADER (plan 5589). The reason carries no tag lines (plan 6111): what a Stop
//     demanded or offered is recorded in the index's marker store only.
//   - LOOP-SAFE: one reopen per turn (plan 8632). The stop that follows a reopen says
//     `stop_hook_active`, and it loads and records nothing, so the repeated reply the header asks
//     for is not shown again. A demanded page is also recorded as it is demanded, so a later turn
//     does not demand it twice.
//   - FAIL-SAFE on no session id: without a context id we cannot dedupe, and a stop-block that
//     can't dedupe would reopen the turn every time → an infinite loop. So with no context id we
//     do NOTHING (the prompt side fails OPEN by injecting every time, which is safe; the Stop side
//     must fail CLOSED).
//   - HEADLESS NO-OP (plan 2785): see loader-common.mjs § Headless guard.
//   - FAILS OPEN + SILENT otherwise: bad/missing stdin, an unparseable payload, or a single source
//     throwing never blocks the turn (empty stdout, exit 0).
//
// evaluateHook is exported for unit tests; main() runs only when the file is invoked directly.

import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  readStdin,
  emitStopBlock,
  isHeadlessInvocation,
  isWikiPushOff,
} from './lib/loader-common.mjs';
import { evaluateStop, normalizeHookPayload, ROSTER_GUARD } from './lib/subject-index.mjs';
import { loadTextSources } from './prompt-wiki-dispatch.mjs';

export { ROSTER_GUARD };

// Repo root of the checkout THIS hook runs in (main checkout or worktree) — two levels up from
// scripts/hooks/. Pointer lines resolve page paths against it so the reopened turn can pass them
// to the Read tool verbatim (Read requires ABSOLUTE paths, and the global CLAUDE.md full-paths
// rule applies to any visible output — 1330 review).
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

// The Stop block as DATA: { reason, systemMessage }, or null when there is nothing to reopen for
// (no context id, no reply text, nothing fresh). `opts` is the subject index's deps (repoRoot,
// tmpdir, now, readTranscript, readReply) plus `stderr`, `harness`, `registry` and `env` (tests;
// default the process environment).
export async function evaluateHook(payload, opts = {}) {
  // plan 6591: WIKI_PUSH=off (set by the review runner for a worker that gets no pushed pages)
  // reopens nothing and records nothing; asked before any source is loaded.
  if (isWikiPushOff(opts.env)) return null;
  const ctx = normalizeHookPayload(payload, {
    event: 'Stop',
    harness: opts.harness,
    readReply: opts.readReply,
    env: opts.env,
  });
  // No context id → cannot dedupe → MUST NOT block (a stop-block without dedup would reopen the
  // turn forever). Fail CLOSED here, unlike the prompt-side fail-OPEN.
  if (!ctx.reopenAllowed) return null;
  if (!ctx.text.trim()) return null;
  const repoRoot = opts.repoRoot ?? REPO_ROOT;

  const sources = await loadTextSources({ repoRoot, stderr: opts.stderr, registry: opts.registry });
  const rendered = evaluateStop(ctx, sources, { ...opts, repoRoot });
  if (!rendered) return null; // nothing fresh → empty stdout, turn ends normally
  return { reason: rendered.reason, systemMessage: rendered.systemMessage };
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
  const out = await evaluateHook(payload);
  if (out) emitStopBlock(out.reason, out.systemMessage);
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
