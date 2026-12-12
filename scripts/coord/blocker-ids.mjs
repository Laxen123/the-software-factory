// scripts/coord/blocker-ids.mjs — the ONE reader of a Blocked-by line's plan ids (plan 6923).
//
// No imports: both blocked-by-lib.mjs (the promoter, the claim gate, the mirror, the writers'
// checks) and queue-drain.mjs (what the drain may pick) import this leaf, so the two cannot read
// one line two ways and neither imports the other.
//
// Input contract: ONE Blocked-by line whose `~~struck~~` spans are already removed. Output: the ids
// of that line, deduplicated, in first-seen order. Grounding (does a plan with that id exist) stays
// with each caller.
//
// The id rule. After the stripping below, a number of 3 or more digits counts as a plan id when:
//   1. `plan`, `plans`, `plan-`, `plans-` or `#` sits right before it (spaces allowed);
//   2. it is a plan basename: the number is followed by `-` and a letter (`4313-Coord-x`);
//   3. it is the first thing at the top level of the line (only spaces, `>` or `*` before it);
//   4. it follows a counted number with only `,` `+` `/` `&` `-` `and` `or` between them.
// The same rule runs inside parentheses, without case 3 (a cue right before the `(` still counts).
// Every other number is text. Known gap: a line that opens with a count ("125 of the 154 items ...")
// still reads 125; the writers print the waits they read, which shows it at write time.

// Inline code spans (`...`) and ISO dates are pure evidence/reference syntax, never a
// plan-blocker declaration — stripped before grounding numerals (design B, plan 2417):
// a source line ref like `wake-stalls.mjs:327` or a bare `2026-07-25` must not ground
// as a blocker just because the number inside happens to also be a real plan id.
const CODE_SPAN_RX = /`[^`\n]*`/g;
const ISO_DATE_RX = /\b\d{4}-\d{2}-\d{2}\b/g;

// plan 4324 (phantom blockers the new frontmatter mirror made VISIBLE as wrong links): two
// more evidence-syntax shapes whose digits are never a plan reference, stripped the same way
// as code spans and ISO dates above, before any numeral is grounded.
//
// (1) A hyphen/slash-JOINED token that starts with a LETTER — a branch name
//     (`worktree-4288-FABLE-DQ-se-rerun-4281-booking-twin-cohort`), a path
//     (`docs/superpowers/plans/ready/4313-x.md`, `src/util/x.mjs`), a record id
//     (`record-087`). Every numeral inside it is part of a name, not a plan reference: plan 4288's
//     line named its own branch and read back as "blocked by 4281". A token starting with a
//     DIGIT is left alone, so the real forms survive: a plan basename `4313-FABLE-Pipe-x` (the
//     basename cue below), an id list `1551/1552/1554`, a range `4300-4310`. `plan-4313` /
//     `plans-4320` (the cue word joined straight to an id) is also left alone. The lookbehind
//     keeps a match from starting mid-token (e.g. at `FABLE` inside `4313-FABLE-x`).
const JOINED_NAME_TOKEN_RX = /(?<![\w./-])(?!plans?-\d)[A-Za-z][\w.]*(?:[-/][\w.]+)+/gi;
// (2) A 19xx/20xx year written as part of a calendar date: next to a month name (English or
//     Swedish, full or abbreviated — "October 2026", "31 Oct 2026", "Oct. 2026", "2026 oktober"),
//     or a numeric day/month/year or year/month form ("28/09/2026", "2026/09", "2026-09"). A bare
//     "2026" on its own is NOT stripped — nothing but the date context distinguishes it from
//     plan 2026, so it keeps counting exactly as before.
const MONTH_NAME_SRC =
  '(?:jan(?:uary|uari)?|feb(?:ruary|ruari)?|mar(?:ch|s)?|apr(?:il)?|ma[yj]|jun[ei]?|jul[iy]?|' +
  'aug(?:ust|usti)?|sept?(?:ember)?|okt(?:ober)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?';
const YEAR_SRC = '(?:19|20)\\d{2}';
const DATE_YEAR_RX = new RegExp(
  [
    `\\b${MONTH_NAME_SRC}(?:\\s+\\d{1,2}(?:st|nd|rd|th)?,?)?\\s+${YEAR_SRC}\\b`,
    `\\b${YEAR_SRC}\\s+${MONTH_NAME_SRC}(?![\\w])`,
    `\\b\\d{1,2}[./]\\d{1,2}[./]${YEAR_SRC}\\b`,
    `\\b${YEAR_SRC}[-/.]\\d{1,2}\\b(?![-/.]\\d)`,
  ].join('|'),
  'gi',
);

// `\b` on both sides (plan 2417 fix during the corpus audit): without it a plain
// `\d{3,}` also matches the digits inside "1000px"/"q80"-style tokens, since digits
// and letters are both \w — a real false positive the OLD `\b(\d{3,})\b` avoided.
// Shared by both the top-level and parenthetical passes below (sonnet-review
// simplification finding) so a future widening/narrowing can't drift between them.

// plan 6765: three shapes in a Blocked-by line are never a wait, whatever number they carry:
// everything after a TOP-LEVEL `unblock:` (what lifts the wait, not what it waits on), a quarter
// date (`2027-Q1`, `Q1 2027`) and a quantity (`n>=600`, `~$300`, `~264 remaining`). Parentheses and
// possessives (`plan 477's lane`) are NOT stripped: the archive and blocked-by-lib.test.mjs's
// PLAN_484 fixture show real waits written that way. Input is ONE Blocked-by line whose `~~struck~~`
// spans are already removed; the cut runs per line, before any join. The ONE copy: blocked-by-lib.mjs
// imports it (queue-drain cannot import the lib back), so the two readers cannot disagree.
// Review rounds 1-2 (65bee4, 1rh2p5d): a hyphenated or joined quarter (`2027-Q1`, `2027Q1`) is
// always a date; the space form (`2041 Q2`) is a date only when no plan cue (`plan`, `plan-`, `#`)
// sits right before the number, because `plan 2041 Q2 rerun` names plan 2041.
const QUARTER_DATE_RX =
  /\b(?:19|20)\d{2}-?Q[1-4]\b|(?<!\bplans?[\s-]*|#)\b(?:19|20)\d{2}\s+Q[1-4]\b|\bQ[1-4][-\s](?:19|20)\d{2}\b/gi;
const QUANTITY_RX = /(?:[<>]=?|=|≥|≤|≈|~?\$|~)\s*\d{3,}\b/g;
export function stripBlockerContext(line) {
  // Blank every balanced (...) span (innermost first, same length) so a parenthesised `unblock:`
  // never cuts and the index maps 1:1 onto the original line.
  // Review round 1 (4f4b49): inline code spans are blanked too, so a quoted `unblock:` never cuts
  // (blocked-by-lib strips code spans before it calls this helper).
  let blanked = line.replace(/`[^`]*`/g, (m) => ' '.repeat(m.length));
  for (;;) {
    const next = blanked.replace(/\([^()]*\)/g, (m) => ' '.repeat(m.length));
    if (next === blanked) break;
    blanked = next;
  }
  const cut = blanked.search(/\bunblock:/i);
  const head = cut === -1 ? line : line.slice(0, cut);
  return head.replace(QUARTER_DATE_RX, ' ').replace(QUANTITY_RX, ' ');
}

// Case 1 and case 4 of the id rule (see the header). `plan`/`plans`/`plan-`/`#` right before a number.
const ID_TOKEN_RX = /\b\d{3,}\b/g;
const CUE_BEFORE_RX = /(?:\bplans?\b[\s-]*|#\s*)$/i;
const BASENAME_AFTER_RX = /^-[A-Za-z]/;
const LIST_CONTINUE_RX = /^\s*(?:[-,+/&]|,?\s*(?:and|or))\s*$/i;
// Case 3: only spaces, `>` or `*` before the number. `:` is NOT allowed: a date-led line
// ("2026-12-01: 125 ...") becomes " : 125 ..." once the date is blanked, and 125 must not count.
const LEADING_PREFIX_RX = /^[\s>*]*$/;

function isCuedAt(text, index, len) {
  return (
    CUE_BEFORE_RX.test(text.slice(0, index)) || BASENAME_AFTER_RX.test(text.slice(index + len))
  );
}

// Repeatedly blank out balanced `(...)` spans, innermost-out, so nesting resolves.
function stripParens(s) {
  let prev;
  let cur = s;
  do {
    prev = cur;
    cur = cur.replace(/\([^()]*\)/g, ' ');
  } while (cur !== prev);
  return cur;
}

// EVERY parenthetical span's own text, at EVERY nesting depth, plus whether the text immediately
// before its own `(` is a cue (`plan (2199)`). Innermost spans are collected, blanked with
// same-length spaces (an enclosing paren keeps its own parens), and the pass repeats outward.
function allParenSpans(s) {
  const spans = [];
  let cur = s;
  for (;;) {
    const found = [...cur.matchAll(/\(([^()]*)\)/g)];
    if (found.length === 0) return spans;
    for (const m of found) {
      spans.push({ text: m[1], cuedByEnclosing: CUE_BEFORE_RX.test(cur.slice(0, m.index)) });
    }
    cur = cur.replace(/\(([^()]*)\)/g, (m) => ' '.repeat(m.length));
  }
}

// Ids within ONE span of text: cued by a cue word or a basename, chained to a counted id by a list
// separator, cued by a cue sitting just outside the paren (first id only), and, at the top level
// only, the first number on the line.
function idsInSpan({ text, cuedByEnclosing, topLevel }) {
  const ids = [];
  const nums = [...text.matchAll(ID_TOKEN_RX)];
  let chainOpen = false;
  for (let i = 0; i < nums.length; i++) {
    const m = nums[i];
    const leads = topLevel && i === 0 && LEADING_PREFIX_RX.test(text.slice(0, m.index));
    if (isCuedAt(text, m.index, m[0].length) || (i === 0 && cuedByEnclosing) || leads) {
      ids.push(m[0]);
      chainOpen = true;
      continue;
    }
    if (
      chainOpen &&
      LIST_CONTINUE_RX.test(text.slice(nums[i - 1].index + nums[i - 1][0].length, m.index))
    ) {
      ids.push(m[0]);
      continue;
    }
    chainOpen = false;
  }
  return ids;
}

/**
 * The plan ids one Blocked-by line names (input contract and id rule: see the header).
 * @param {string} line one Blocked-by line, struck spans already removed
 * @returns {string[]} ids, deduplicated, first-seen order
 */
export function blockerIdsOfLine(line) {
  const noCode = line.replace(CODE_SPAN_RX, ' ');
  const text = stripBlockerContext(noCode)
    .replace(ISO_DATE_RX, ' ')
    .replace(JOINED_NAME_TOKEN_RX, ' ')
    .replace(DATE_YEAR_RX, ' ');
  const found = [...idsInSpan({ text: stripParens(text), cuedByEnclosing: false, topLevel: true })];
  for (const span of allParenSpans(text)) found.push(...idsInSpan({ ...span, topLevel: false }));
  return [...new Set(found)];
}
