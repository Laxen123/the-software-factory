// scripts/hooks/lib/transcript-presence.mjs — "what did the hooks inject into THIS context since its
// last compaction", read from the context's own Claude Code transcript (plan 6111).
//
// WHAT IT IS. The transcript reader behind the subject index's presence seam
// (scripts/hooks/lib/subject-index.mjs § Presence). `makeTranscriptReader(opts)` returns
//     readTranscript({ ownTranscriptPath, contextId })
//       -> { kind: 'transcript', texts, carriers, since, stats }   the transcript can be trusted
//       -> { kind: 'unknown', reason }                              it cannot; the caller falls back
//                                                                   to its marker store
// `texts` are the tag-line excerpts of every injection carrier after the last compaction (see
// § Excerpts); the index parses the tags and checks their nonces, so a tag quoted from another
// context never counts. `carriers` is how many carriers that window holds (with or without tags),
// `since` the window's start in epoch ms (0 = the file's start), `stats` how the call read the file.
//
// CLAUDE CODE ONLY. Codex keeps the marker store: its vendor marks `transcript_path` nullable and
// the rollout format unstable, and plan 6111 task 2.0d did not prove it readable. The index passes
// no reader for a Codex context. Kit-generic: no project word appears here.
//
// ── The format this reader trusts (measured on Claude Code 2.1.32x transcripts, 2026-11-13) ──
// One JSON object per line, appended by the harness. Undocumented; every assumption is checked.
//   carrier   {type:'attachment', timestamp:<ISO>, attachment:{type:'hook_additional_context',
//              content:[<string>…], hookEvent, hookName, toolUseID}}  — one per hook injection
//              (SessionStart, UserPromptSubmit, PreToolUse, PostToolUse). `content` holds the text
//              exactly as the hook printed it. `rendered` beside it is the harness's own wrapping
//              and is NOT read.
//   boundary  {type:'system', subtype:'compact_boundary', uuid, timestamp, compactMetadata:{…}}.
//              Recognised ONLY by its parsed type/subtype: the literal string also turns up in
//              ordinary tool output (this plan's authoring session holds it).
//   ignored   every other entry, notably `api-request-blob` / `api-request`, which repeat whole
//              requests (injected text included) and so would forge presence if matched by bytes.
// A line is parsed only when it holds one of the two needles below; the rest is skipped unread.
// A transcript entry the compaction "preserved" (compactMetadata.preservedSegment) sits BEFORE the
// boundary and is treated as gone: at worst one page re-injects once, never a page hidden.
//
// ── Unknown, never a guess ──────────────────────────────────────────────────────────────────
// No path, a missing file (the first prompt of a session: the file does not exist yet, task 2.0a),
// an unreadable file, a window in which no line parses, a needle line that does not parse (a
// partial LAST line is normal and is skipped: the harness may be mid-write), a carrier without a
// string-array `content` or a parseable `timestamp`, a boundary without a parseable `timestamp`, an epoch file that does not parse, a capped
// scan that found no boundary, or ANY throw → { kind: 'unknown' }. The index then uses its
// marker store, so a broken reader degrades to the pre-6111 behaviour, never to silence.
//
// ── Compact epoch (orchestrator decision, plan 6111) ─────────────────────────────────────────
// The SessionStart(compact) hook (scripts/hooks/wiki-markers-compact-reset.mjs) calls
// `writeCompactEpoch(contextId)`, which writes `<store base>/compacted/<context>` with the current
// time. The reader ignores every carrier whose `timestamp` is earlier than that epoch. So the
// re-inject after a compaction is correct even if the harness writes `compact_boundary` AFTER the
// next hook fires (that ordering is unmeasured). The window's start is whichever is later: the
// last boundary line or the epoch.
//
// ── No cache (Session decision 7 of plan 6111) ──────────────────────────────────────────────
// Every call scans fresh, backward from the end of the file to the last parsed compact boundary (or
// the cap). An earlier design kept a derived cache of the window; /gpt-review round 2 found five ways
// it could trust a stale window after an in-place rewrite, so the cache is gone and with it the class.
// Measured on this machine (plan 6111, 2026-11-13): about 6 ms in-process back to the last boundary
// of a 146 MB compacted transcript, about 38 ms for a 29 MB uncompacted one; MAX_SCAN_BYTES caps
// every call. The reader writes nothing: the only file it reads besides the transcript is the epoch.
//
// ── Excerpts ─────────────────────────────────────────────────────────────────────────────────
// A carrier's text can be 24 KB; the window can hold dozens. The reader keeps only the lines of a
// carrier that contain TAG_PREFIX (the subject index's tag-line opener), so the result stays small.
// The strict tag grammar and the nonce check remain the index's (parseTagLines / tagNonce).
//
// FAIL OPEN everywhere: this module never throws to its caller.

import {
  openSync,
  readSync,
  fstatSync,
  closeSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir as osTmpdir } from 'node:os';
import { storeRootsAt } from '../../coord/wiki-fold.mjs';

// The two byte needles a line must hold to be parsed at all.
export const CARRIER_NEEDLE = 'hook_additional_context';
export const BOUNDARY_NEEDLE = 'compact_boundary';
// The subject index's tag-line opener (subject-index.mjs § Tag lines); see § Excerpts.
export const TAG_PREFIX = '<!-- subject:';

// Read granularity. 1 MiB keeps a scan of a compacted transcript (2.8-5.3 MB back to the last
// boundary, plan 6111 measurement table 2026-11-13) to a handful of reads.
export const CHUNK_BYTES = 1 << 20;
// The most a scan reads backwards before it gives up on finding a boundary and answers unknown
// (marker store). Source: plan 6111 transcript-reader latency run, 2026-11-13, this machine
// (recorded in the plan's hand-back): a scan of the largest uncompacted transcript found (29.1 MB,
// the whole file) took about 38 ms against the plan's +50 ms median budget, so 32 MiB keeps every
// measured uncompacted file readable and bounds the worst call near that budget.
export const MAX_SCAN_BYTES = 32 << 20;
// A needle line longer than this is still parsed; a NON-needle line is parsed for the
// "anything parses here" format check only when it is shorter.
const FORMAT_PROBE_MAX_LINE = 64 << 10;
const NL = 0x0a;

const BOUNDARY_BUF = Buffer.from(BOUNDARY_NEEDLE);
const CARRIER_BUF = Buffer.from(CARRIER_NEEDLE);

// ── Store layout ─────────────────────────────────────────────────────────────────────────────

const safeKey = (id) => String(id).replace(/[^A-Za-z0-9_-]/g, '_');

export function compactEpochFile(contextId, tmp = osTmpdir()) {
  if (!contextId) return null;
  return join(storeRootsAt(tmp).compacted, safeKey(contextId));
}

// Record "this context was compacted now". Returns the file written, or null (no context id, or
// the write failed: fail open, the marker store reset still re-injects).
export function writeCompactEpoch(contextId, { tmpdir: tmp, now = Date.now } = {}) {
  const file = compactEpochFile(contextId, tmp);
  if (!file) return null;
  try {
    const ms = now();
    mkdirSync(storeRootsAt(tmp).compacted, { recursive: true });
    writeFileSync(file, JSON.stringify({ at: new Date(ms).toISOString(), ms }));
    return file;
  } catch {
    return null;
  }
}

// The epoch in ms, 0 when none was written; throws on an epoch file that does not parse (the
// reader turns that into unknown).
export function readCompactEpoch(contextId, { tmpdir: tmp } = {}) {
  const file = compactEpochFile(contextId, tmp);
  if (!file) return 0;
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return 0;
    throw err;
  }
  const ms = JSON.parse(raw)?.ms;
  if (!Number.isFinite(ms)) throw new Error('compact epoch without ms');
  return ms;
}

// ── Line classification ──────────────────────────────────────────────────────────────────────

class FormatDoubt extends Error {}

function excerpt(content) {
  const out = [];
  for (const part of content) {
    if (!part.includes(TAG_PREFIX)) continue;
    for (const line of part.split('\n')) if (line.includes(TAG_PREFIX)) out.push(line);
  }
  return out.join('\n');
}

// Look at one COMPLETE line (no trailing newline). Returns
//   { boundary: {ms} } | { carrier: {ms, tags} } | null
// and sets state.parsedAny when the line (or a probe of it) parsed as an entry. Throws FormatDoubt
// on a needle line that does not parse or a carrier missing its fields.
function classify(line, state) {
  let end = line.length;
  if (end > 0 && line[end - 1] === 0x0d) end -= 1; // CRLF tolerance
  const buf = end === line.length ? line : line.subarray(0, end);
  const hasBoundary = buf.indexOf(BOUNDARY_BUF) !== -1;
  const hasCarrier = !hasBoundary && buf.indexOf(CARRIER_BUF) !== -1;
  if (!hasBoundary && !hasCarrier) {
    if (!state.parsedAny && buf.length > 0 && buf.length < FORMAT_PROBE_MAX_LINE) {
      try {
        const j = JSON.parse(buf.toString('utf8'));
        if (j && typeof j.type === 'string') state.parsedAny = true;
      } catch {
        /* the probe moves on to the next short line */
      }
    }
    return null;
  }
  let j;
  try {
    j = JSON.parse(buf.toString('utf8'));
  } catch {
    throw new FormatDoubt('a needle line does not parse');
  }
  if (!j || typeof j !== 'object' || typeof j.type !== 'string') {
    throw new FormatDoubt('a needle line is not an entry');
  }
  state.parsedAny = true;
  if (j.type === 'system' && j.subtype === BOUNDARY_NEEDLE) {
    const ms = Date.parse(j.timestamp);
    if (!Number.isFinite(ms))
      throw new FormatDoubt('a compact boundary lacks a parseable timestamp');
    return { boundary: { ms } };
  }
  // A carrier can also mention the other needle inside its text, so check it whichever matched.
  if (j.type === 'attachment' && j.attachment?.type === CARRIER_NEEDLE) {
    const content = j.attachment.content;
    const ms = Date.parse(j.timestamp);
    if (
      !Array.isArray(content) ||
      !content.every((c) => typeof c === 'string') ||
      !Number.isFinite(ms)
    ) {
      throw new FormatDoubt('a carrier lacks content[] or timestamp');
    }
    return { carrier: { ms, tags: excerpt(content) } };
  }
  return null; // a tool result, a blob, a user message quoting a needle: not ours
}

// ── Scans ────────────────────────────────────────────────────────────────────────────────────

function readAt(fd, pos, len) {
  const buf = Buffer.allocUnsafe(len);
  let got = 0;
  while (got < len) {
    const n = readSync(fd, buf, got, len - got, pos + got);
    if (n === 0) break;
    got += n;
  }
  return got === len ? buf : buf.subarray(0, got);
}

// Backward from the end of the file to the last boundary (or the cap floor). Returns
// { scannedTo, boundary: {ms}|null, capped, parsedAny, carriers:[{ms,tags}], read }.
function scan(fd, size, { chunkBytes, maxScanBytes }) {
  const floor = Math.max(0, size - maxScanBytes);
  const state = {
    scannedTo: null,
    boundary: null,
    capped: false,
    parsedAny: false,
    carriers: [],
    read: 0,
  };
  // Classify one complete line; true when it is the boundary.
  const take = (line) => {
    const hit = classify(line, state);
    if (hit?.boundary) {
      state.boundary = hit.boundary;
      return true;
    }
    if (hit?.carrier) state.carriers.push(hit.carrier);
    return false;
  };
  let pos = size;
  // `carry` holds bytes [pos, …): the end of a line whose start lies before `pos`. It ends with a
  // newline once the scan has seen the file's last line end (scannedTo set); before that it is the
  // partial last line, which is never classified.
  let carry = null;
  while (pos > floor && !state.boundary) {
    const len = Math.min(chunkBytes, pos - floor);
    const start = pos - len;
    const chunk = readAt(fd, start, len);
    if (chunk.length !== len) throw new Error('short read');
    state.read += chunk.length;
    let data = carry ? Buffer.concat([chunk, carry]) : chunk;
    pos = start;
    carry = null;
    if (state.scannedTo === null) {
      const last = data.lastIndexOf(NL);
      if (last === -1) {
        carry = data; // no line end yet: still inside the partial last line
        continue;
      }
      state.scannedTo = start + last + 1;
      data = data.subarray(0, last + 1); // the trailing partial line is skipped (mid-write)
    }
    // `data` ends with a newline. Its bytes up to the first newline may continue a line that began
    // in an earlier chunk (the carry); the lines after it are complete. Split forward (a forward
    // byte search is far faster than lastIndexOf here), then classify newest first.
    const first = data.indexOf(NL);
    carry = data.subarray(0, first + 1);
    const starts = [];
    for (let s = first + 1; s < data.length; ) {
      starts.push(s);
      s = data.indexOf(NL, s) + 1;
    }
    for (let i = starts.length - 1; i >= 0; i--) {
      const s = starts[i];
      const e = (i + 1 < starts.length ? starts[i + 1] : data.length) - 1; // its newline
      if (take(data.subarray(s, e))) break;
    }
  }
  // The carried line is the first line of the read region. It is complete at offset 0 (the file's
  // first line) and also at a cap floor when the byte just before the floor is a newline (the line
  // starts exactly at the floor); otherwise it continues into unread bytes and is skipped.
  if (!state.boundary && carry && state.scannedTo !== null) {
    const startsALine = pos === 0 || readAt(fd, pos - 1, 1)[0] === NL;
    if (startsALine) take(carry.subarray(0, carry.length - 1));
  }
  if (state.scannedTo === null) state.scannedTo = 0; // no complete line at all
  if (!state.boundary && floor > 0) state.capped = true; // older bytes unread: cannot know
  state.carriers.reverse(); // collected newest first
  return state;
}

// One read of `path`: { state, stats } or throws (the caller turns every throw into unknown).
function scanFile(path, opts) {
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    const state = scan(fd, size, opts);
    return { state, stats: { read: state.read, size, scannedTo: state.scannedTo } };
  } finally {
    closeSync(fd);
  }
}

// ── The reader ───────────────────────────────────────────────────────────────────────────────

// opts: tmpdir (store base parent; default os.tmpdir()), chunkBytes, maxScanBytes. Every option
// exists for tests and measurement.
export function makeTranscriptReader({
  tmpdir: tmp,
  chunkBytes = CHUNK_BYTES,
  maxScanBytes = MAX_SCAN_BYTES,
} = {}) {
  return function readTranscript({ ownTranscriptPath, contextId } = {}) {
    if (!ownTranscriptPath || !contextId)
      return { kind: 'unknown', reason: 'no transcript path or context' };
    try {
      const epoch = readCompactEpoch(contextId, { tmpdir: tmp });
      const { state, stats } = scanFile(ownTranscriptPath, { chunkBytes, maxScanBytes });
      if (state.capped)
        return { kind: 'unknown', reason: 'no boundary within the scan cap', stats };
      if (!state.parsedAny)
        return { kind: 'unknown', reason: 'no line in the window parses', stats };
      const window = state.carriers.filter((c) => c.ms >= epoch);
      return {
        kind: 'transcript',
        texts: window.map((c) => c.tags).filter(Boolean),
        carriers: window.length,
        since: Math.max(epoch, state.boundary?.ms ?? 0),
        stats,
      };
    } catch (err) {
      return {
        kind: 'unknown',
        reason:
          err instanceof FormatDoubt
            ? err.message
            : `read failed (${err?.code ?? err?.message ?? err})`,
      };
    }
  };
}
