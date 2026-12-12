#!/usr/bin/env node
// scripts/hooks/wiki-markers-compact-reset.mjs — SessionStart hook, matcher "compact"
// (plan 1254).
//
// Closes the COMPACTION gap in the once-per-context wiki injection. The subject index injects a
// subject page at most once per context and records it in its marker store so a later mention
// won't re-inject. But when a long session is COMPACTED, the summary can drop the injected page
// while the marker persists — so a later mention re-injects NOTHING, and the session ends up with
// neither the page nor a chance to get it back. This hook fires on the compaction event and
// deletes THIS session's records under every store root (heads, offered, inflight; the
// sub-agent siblings too), so the next mention (or file touch) of a subject re-injects its page —
// restoring knowledge the compaction may have summarized away. It also clears the bulk-fable
// tripwire's opt-in root (OPT_IN_ROOTS).
//
// COMPACT EPOCH (plan 6111). Where presence is read from the transcript
// (scripts/hooks/lib/transcript-presence.mjs), clearing markers alone does not re-inject: the
// pre-compaction injections are still in the file until the harness writes its compact_boundary
// line, and whether that line lands before the next hook fires is unmeasured. So this hook also
// records the compaction time for the context (writeCompactEpoch), and the reader ignores every
// injection older than it. Keyed by the payload's context id (the session, or a sub-agent context
// when the payload names one); a failed write only leaves the boundary line to do the job.
//
// Cost bound: worst case one extra injection per subject per compaction — acceptable by
// design (the alternative is permanently losing the page for the rest of the session).
//
// Belt-and-suspenders: also guards on `payload.source === 'compact'` internally, so a
// misconfigured matcher can't make it clear markers on an ordinary startup/resume. Fails
// OPEN + SILENT: bad/missing stdin or unparseable payload → do nothing, exit 0.
//
// run() is exported for unit tests; main() runs only when invoked directly.

import { fileURLToPath } from 'node:url';
import {
  readStdin,
  parseSessionId,
  parseContextId,
  clearAllRegisteredMarkers,
} from './lib/loader-common.mjs';
import { writeCompactEpoch } from './lib/transcript-presence.mjs';

// Clear this session's markers IFF the payload is a genuine compaction event with a usable
// session id, and record the context's compact epoch. Returns the list of marker dirs removed
// (empty when it declines / no session id); the epoch file is not in it. `opts` (tests):
// tmpdir and now for the epoch.
// Uses clearAllRegisteredMarkers (not the wiki-only clearSessionMarkers) so a compaction
// also sweeps every OPT_IN_ROOTS registrant — currently the bulk-fable tripwire's marker
// (plan 1754 marker-lifecycle fold-in) — restoring the same "re-inject after compaction"
// guarantee to those hooks that the wiki loaders already have.
export function run(payload, opts = {}) {
  if (!payload || payload.source !== 'compact') return [];
  const sessionId = parseSessionId(payload);
  if (!sessionId) return [];
  writeCompactEpoch(parseContextId(payload), { tmpdir: opts.tmpdir, now: opts.now });
  return clearAllRegisteredMarkers(sessionId);
}

function main() {
  const raw = readStdin();
  if (!raw.trim()) return;
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return; // malformed → fail open
  }
  const cleared = run(payload);
  if (cleared.length === 0) return; // nothing reset → empty stdout

  // systemMessage only (no additionalContext): a SessionStart hook's stdout would be added
  // to context, so we keep the JSON to a user-facing note + suppressOutput and inject nothing.
  process.stdout.write(
    JSON.stringify({
      systemMessage:
        '♻️ wiki loaders: cleared this session’s injection markers after compaction (subjects can re-inject)',
      suppressOutput: true,
    }),
  );
}

// Run main() only when invoked directly, so importing for tests never reads stdin.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    main();
  } catch {
    // fail open — a SessionStart hook must never break the session
  }
  process.exit(0);
}
