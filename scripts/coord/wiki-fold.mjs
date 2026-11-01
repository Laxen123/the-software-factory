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

// Split at the first standalone `<!-- fold -->` line outside a fenced code block.
// The marker itself is omitted from both halves. No marker preserves the input exactly.
export function splitFold(value, { hasFrontmatter = false, scanFrom } = {}) {
  const text = String(value);
  const frontmatterEnd =
    scanFrom === undefined && hasFrontmatter ? splitFrontmatter(text).end : undefined;
  const foldScanFrom = scanFrom ?? frontmatterEnd ?? 0;
  const lineRx = /[^\r\n]*(?:\r\n|\n|\r|$)/g;
  lineRx.lastIndex = foldScanFrom;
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
      continue;
    }
    if (!fence && /^<!-- fold -->[ \t]*$/.test(content)) {
      const head = text.slice(0, match.index);
      const tail = text.slice(match.index + line.length);
      return { head, tail, tailBytes: Buffer.byteLength(tail, 'utf8') };
    }
  }

  return { head: text, tail: '', tailBytes: 0 };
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

// The per-loader tmpdir marker roots (plan 1254), moved here unchanged from loader-common.mjs:
//   chain / special / record — per-loader roots, keyed by the loader's own key;
//   subjects — a SHARED root keyed by PAGE SLUG, used by the three subject loaders.
export const CACHE_ROOTS = {
  chain: join(tmpdir(), 'vetapp-chain-wiki'),
  special: join(tmpdir(), 'vetapp-special-record'),
  record: join(tmpdir(), 'vetapp-record-wiki'),
  subjects: join(tmpdir(), 'vetapp-wiki-subjects'),
};
export const ALL_CACHE_ROOTS = Object.values(CACHE_ROOTS);
