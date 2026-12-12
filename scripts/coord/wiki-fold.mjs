// scripts/coord/wiki-fold.mjs — single-owner wiki fold parsing and pointer rendering.
//
// Loader callers declare whether they pass a frontmatter-stripped body or a whole file.
// Whole-file callers opt in with `{ hasFrontmatter: true }`, which prevents a body that
// starts with a Markdown `---` thematic break from being mistaken for YAML frontmatter.

import { join } from 'node:path';
import { tmpdir } from 'node:os';

const FRONTMATTER_RX = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

// Split a whole wiki page at its leading frontmatter fence. `end` is the canonical
// scan offset for callers that must retain the whole input (for example splitFold
// and wiki-size-lint); `body` is for loaders that strip metadata before injection.
// A closing fence may carry Markdown-legal horizontal whitespace.
export function splitFrontmatter(value) {
  const text = String(value);
  const match = text.match(FRONTMATTER_RX);
  if (!match) return { frontmatter: '', body: text, end: 0 };
  return {
    frontmatter: match[1],
    body: text.slice(match[0].length),
    end: match[0].length,
  };
}

// Walk the lines of `text` from offset `from`, tracking Markdown code fences (``` or ~~~, up to
// three leading spaces, closed by a run of the same character at least as long). Each line comes
// back with `code: true` when it is a fence delimiter or sits inside a fence, so a caller looking
// for a structural line (the fold marker, a `## ` heading) never matches one inside code. The one
// fence rule for splitFold and pageSendCut.
function* scanLines(text, from = 0) {
  const lineRx = /[^\r\n]*(?:\r\n|\n|\r|$)/g;
  lineRx.lastIndex = from;
  let fence = null;
  for (const match of text.matchAll(lineRx)) {
    const line = match[0];
    if (!line) break;
    const content = line.replace(/(?:\r\n|\n|\r)$/, '');
    const fenceMatch = content.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!fence) {
        fence = { char: marker[0], length: marker.length };
      } else if (
        marker[0] === fence.char &&
        marker.length >= fence.length &&
        new RegExp(`^ {0,3}${fence.char === '`' ? '`' : '~'}{${fence.length},}[ \\t]*$`).test(
          content,
        )
      ) {
        fence = null;
      }
      yield { line, content, index: match.index, code: true };
      continue;
    }
    yield { line, content, index: match.index, code: fence !== null };
  }
}

// Split at the first standalone `<!-- fold -->` line outside a fenced code block.
// The marker itself is omitted from both halves. No marker preserves the input exactly.
export function splitFold(value, { hasFrontmatter = false, scanFrom } = {}) {
  const text = String(value);
  const frontmatterEnd =
    scanFrom === undefined && hasFrontmatter ? splitFrontmatter(text).end : undefined;
  const foldScanFrom = scanFrom ?? frontmatterEnd ?? 0;

  for (const { line, content, index, code } of scanLines(text, foldScanFrom)) {
    if (!code && /^<!-- fold -->[ \t]*$/.test(content)) {
      const head = text.slice(0, index);
      const tail = text.slice(index + line.length);
      return { head, tail, tailBytes: Buffer.byteLength(tail, 'utf8') };
    }
  }

  return { head: text, tail: '', tailBytes: 0 };
}

// The head a loader would send for one page body, before any byte cap: YAML frontmatter
// removed (when the caller passes a whole file), everything above the fold marker kept.
// `totalBytes` is everything the page holds past the frontmatter (trimmed head plus tail).
// Defined here (plan 6592, moved unchanged from scripts/hooks/lib/loader-common.mjs, which
// re-exports it) so the size lint measures the cut with the loaders' own code.
export function pageHead(body, hasFrontmatter) {
  const text = String(body);
  const { head, tailBytes } = splitFold(text, { hasFrontmatter });
  const start = hasFrontmatter ? splitFrontmatter(text).end : 0;
  const headText = head.slice(start);
  // Trailing whitespace is never sent, so it is never counted as "more on this page".
  const totalBytes = Buffer.byteLength(headText.trimEnd(), 'utf8') + tailBytes;
  return { head: headText, tailBytes, totalBytes };
}

// Cut `head` to at most `cap` bytes on a line boundary (a single over-long first line is
// cut mid-line rather than dropped). Returns the text unchanged when it already fits.
// Exported (plan 6111) so scripts/hooks/lib/subject-index.mjs renders with this exact cut.
// Defined here since plan 6592 (moved unchanged from loader-common.mjs, which re-exports it).
export function capHead(head, cap) {
  if (Buffer.byteLength(head, 'utf8') <= cap) return head;
  let out = '';
  let used = 0;
  for (const line of head.split(/(?<=\n)/)) {
    const n = Buffer.byteLength(line, 'utf8');
    if (used + n > cap) {
      if (used === 0) out = Buffer.from(line, 'utf8').subarray(0, cap).toString('utf8');
      break;
    }
    out += line;
    used += n;
  }
  return out;
}

// What the loaders send of one whole wiki page (frontmatter included in `value`), measured with
// their own cut: pageHead, then capHead at PAGE_SEND_CAP on the trimmed head, as `render` in
// scripts/hooks/lib/subject-index.mjs does (plan 6592). Returns null when the whole head is sent.
// Otherwise { headBytes, sentBytes, cutInside, neverSent }: `cutInside` is the `## ` heading whose
// section loses text partway (the empty string when the cut falls in the text above the first
// `## ` heading, null when the cut falls only on blank lines right before a heading, so no section
// is cut partway); `neverSent` lists the `## ` headings (title text, `## ` dropped) that start at or
// after the cut. Headings inside code fences are not headings.
export function pageSendCut(value) {
  const { head } = pageHead(value, true);
  const full = head.trimEnd();
  const sent = capHead(full, PAGE_SEND_CAP);
  if (sent.length === full.length) return null;
  const cutAt = sent.length;
  const headings = [];
  for (const { content, index, code } of scanLines(full)) {
    if (!code && /^## +\S/.test(content)) {
      headings.push({ title: content.replace(/^## +/, '').trimEnd(), index });
    }
  }
  const neverSent = headings.filter((h) => h.index >= cutAt).map((h) => h.title);
  const before = headings.filter((h) => h.index < cutAt);
  const nextIndex = headings.find((h) => h.index >= cutAt)?.index ?? full.length;
  const lostPartway = full.slice(cutAt, nextIndex).trim() !== '';
  let cutInside = null;
  if (lostPartway) cutInside = before.length ? before[before.length - 1].title : '';
  return {
    headBytes: Buffer.byteLength(full, 'utf8'),
    sentBytes: Buffer.byteLength(sent, 'utf8'),
    cutInside,
    neverSent,
  };
}

export function foldPointerLine(rel, tailBytes) {
  return `… tail: ${(tailBytes / 1024).toFixed(1)} KB more on this page (Read ${rel} for the full text)`;
}

// Describe where a page's head ends, for callers that must ask a Read tool for the head
// only (the Stop hook, plan 4403). Reuses splitFold's fence-aware scan — never a second
// fold regex. `headLines` is the number of file lines above the fold marker (frontmatter
// included, because a Read `limit` counts from line 1 of the file); it is null when the
// page has no fold marker or the marker is its first line (nothing above it to limit to).
export function foldHeadInfo(value, opts = {}) {
  const text = String(value);
  const { head, tailBytes } = splitFold(text, opts);
  const folded = head.length !== text.length;
  const headLines = folded ? (head.match(/\r\n|\n|\r/g) || []).length : 0;
  return {
    folded,
    headLines: folded && headLines > 0 ? headLines : null,
    headBytes: Buffer.byteLength(head, 'utf8'),
    tailBytes,
  };
}

// The Read `limit` the Stop hook must demand for a page (plan 4403 F2): the number of file lines
// covering the page head, ALWAYS present, never past the fold marker and never more than
// PAGE_SEND_CAP bytes of head after the frontmatter. `bytes` is what those lines cost against the
// reopen budget (frontmatter excluded, as for the prompt-side loaders). Reuses splitFold's
// fence-aware scan for the fold. A head whose first line alone exceeds the cap still yields 1
// line but reports `oversized: true` — a line-based limit cannot cut it, so the caller must not
// demand that Read.
export function headReadLimit(value, opts = {}) {
  const text = String(value);
  const { head } = splitFold(text, opts);
  const start = opts.hasFrontmatter ? splitFrontmatter(text).end : 0;
  const fmBytes = Buffer.byteLength(head.slice(0, start), 'utf8');
  const allowed = fmBytes + PAGE_SEND_CAP;
  let lines = 0;
  let contentLines = 0;
  let used = 0;
  for (const m of head.matchAll(/[^\r\n]*(?:\r\n|\n|\r)|[^\r\n]+$/g)) {
    const n = Buffer.byteLength(m[0], 'utf8');
    // Frontmatter lines always ride (they fit by construction); the first CONTENT line is always
    // taken too, so an uncuttable one shows up as `oversized` rather than a limit that stops at
    // the frontmatter and sends no head at all. Blank lines do not count as content, so a blank
    // line after the frontmatter cannot stand in for the first real body line.
    const pastFrontmatter = used >= fmBytes;
    if (pastFrontmatter && contentLines > 0 && used + n > allowed) break;
    lines += 1;
    used += n;
    if (pastFrontmatter && m[0].trim() !== '') contentLines += 1;
  }
  const oversized = used > allowed;
  const bytes = Math.min(PAGE_SEND_CAP, used - fmBytes);
  return { lines: Math.max(1, lines), bytes: Math.max(0, bytes), oversized };
}

// ── Shared with the loaders and the size lint (plan 4403) ────────────────────
// Defined HERE because scripts/coord/ may import only scripts/coord/** (wiki-size-lint.mjs needs
// both for its `--report` and its NEAR-CAP message), and loader-common.mjs imports from here and
// re-exports them, so the loaders and the lint read ONE definition.

// Send budgets (session decisions S1 + S4): a page never grows a prompt by more than
// PAGE_SEND_CAP bytes of head, and one render call (or one Stop reopen) never sends more than
// PROMPT_SEND_BUDGET bytes of heads in total. The numbers are the lint's own vocabulary
// (INJECTED_WARN 8 KB, PULL_WARN 24 KB), so a page that warns is a page that is truncated.
export const PAGE_SEND_CAP = 8 * 1024;
export const PROMPT_SEND_BUDGET = 24 * 1024;

// The marker store of the one subject index (plan 6111): ONE root with three key kinds, replacing
// the per-loader roots plan 1254 introduced. Layout and semantics: scripts/hooks/lib/subject-index.mjs
// § Marker store. A new directory name on purpose: a one-time re-inject per live session (the
// plan 4172 precedent).
//   heads    — a page whose head (or a Stop-demanded page) was sent: {hook, bytes, at}
//   offered  — an optional Stop pointer already offered once
//   inflight — a turn-scoped claim that keeps parallel hooks of one turn from injecting a page twice
// Beside the marker kinds, one file the transcript reader (scripts/hooks/lib/transcript-presence.mjs)
// owns. It is not a marker kind: the compaction reset does not clear it (ALL_CACHE_ROOTS below
// leaves it out) and the size report does not sum it.
//   compacted   — `<context>`: the time of this context's last SessionStart(compact), the compact epoch
export const STORE_ROOT_NAME = 'coord-subject-index';
export function storeRootsAt(tmp = tmpdir()) {
  const base = join(tmp, STORE_ROOT_NAME);
  return {
    base,
    heads: join(base, 'heads'),
    offered: join(base, 'offered'),
    inflight: join(base, 'inflight'),
    compacted: join(base, 'compacted'),
  };
}
// A collision-free, filesystem-safe file name for an identity (`/` and every other unsafe byte
// become `~XX`), and its inverse.
export function encodeKey(identity) {
  let out = '';
  for (const byte of Buffer.from(String(identity), 'utf8')) {
    const c = String.fromCharCode(byte);
    out += /[A-Za-z0-9._-]/.test(c) ? c : `~${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

export function decodeKey(name) {
  const bytes = [];
  const s = String(name);
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '~' && /^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3))) {
      bytes.push(parseInt(s.slice(i + 1, i + 3), 16));
      i += 2;
    } else bytes.push(s.charCodeAt(i));
  }
  return Buffer.from(bytes).toString('utf8');
}
// The roots the compaction reset clears (every kind), and the one `wiki-size-lint --report` sums.
export const ALL_CACHE_ROOTS = (() => {
  const r = storeRootsAt();
  return [r.heads, r.offered, r.inflight];
})();
export const REPORT_MARKER_ROOT = storeRootsAt().heads;
