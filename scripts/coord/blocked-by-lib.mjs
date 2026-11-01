// scripts/coord/blocked-by-lib.mjs — parse a plan's **Blocked-by:** declaration(s) into
// the set of plan-ids it depends on, and classify whether those dependencies have
// all cleared. ONE matcher shared by two consumers so they can never drift:
//   - done-worktree's promoteWaitingBlocked (auto-mv a now-unblocked plan to ready/)
//   - lint-stale-blocked.mjs (advisory: surface plans whose blockers all archived)
//
// WHY THIS EXISTS (plan 569): the prior promoteWaitingBlocked matched the blocker's
// FULL FILENAME after a `Blocked-by-plan:` / `Blocked by:` token. No real plan writes
// either — the canonical token is `**Blocked-by:**` and blockers are named by bare id
// (`plan 477`, `474`). So the auto-promoter never fired: plan 484 sat in
// waiting-blocked/ ~2h after its last blocker (477) landed (2026-06-13) until a human
// spotted it. This matcher keys on the real convention instead.
//
// SCOPING (plan 2446): every exported entry point below takes RAW plan content
// (frontmatter present or absent — a caller need never pre-strip) and scopes the
// scan itself, at this ONE seam, to the drainable body:
//   1. frontmatter is stripped first (plan 2360/2368's frontmatter-shadow class — a
//      YAML `summary:` block scalar quoting "Blocked-by: …" must never read as this
//      plan's own declaration). Was already true for queue-drain.mjs's OWN twin
//      extractor (plan 2368); this file's `done-worktree.mjs`/`lint-stale-blocked.mjs`
//      callers still passed RAW content until now — the two "one source of truth"
//      call paths disagreed, which is worse than both being wrong.
//   2. the body is then scoped to `closeoutTailSpans` — a `**Blocked-by:**` line
//      inside a `split-don't-sink` close-out tail (queue-drain.mjs's own convention,
//      plan 2368) declares a dependency of the DEFERRED operator-local follow-up, not
//      of the drainable body, so it must not gate the whole plan (same reading 2368
//      applied to the operator gates). The unsafe direction (a mis-scoped real
//      blocker silently drains) is answered with VISIBILITY, not silence:
//      `tailOnlyBlockedByLines` below surfaces exactly what a tail-scoped scan
//      dropped, so every consumer can print a loud per-plan note instead of quietly
//      trusting the tail author never misfiled.
//
// `stripFrontmatter` (build-index-lib.mjs), `closeoutTailSpans`, `tailScopedBody`,
// and `tailOnlyBlockedByLines` (all queue-drain.mjs) are imported here, not ported.
// Duplicated blocker literals are pinned identical by cross-module tests,
// the same pattern used for the two other ported literals below. The tail-scoping
// WRAPPER and the tail-only multiset-diff algorithm, by contrast, are NOT ported
// copies (plan 2543 — they used to be, independently, which is exactly the class of
// duplication the ported-literal convention is meant to bound, not extend): this
// file imports queue-drain.mjs's own `tailScopedBody`/`tailOnlyBlockedByLines`
// directly, so there is only ONE tail-scoping algorithm in the repo, not two kept in
// lockstep by a test alone.
import {
  stripFrontmatter,
  splitFrontmatter,
  frontmatterEnd,
  upsertFrontmatterKey,
  claimedIdOfBasename,
  readFrontmatterKey,
  WAITING_BLOCKED_FOLDER,
} from './build-index-lib.mjs';
import {
  tailScopedBody as tailScopedBodyShared,
  tailOnlyBlockedByLines as tailOnlyBlockedByLinesShared,
} from './queue-drain.mjs';
// The shared DELETE twin of build-index-lib's upsertFrontmatterKey (its own header: "promote it
// to the shared module the moment a second one appears" — build-index-lib is outside plan 4324's
// scope, so it is imported from its current owner instead of copied a third time).
import { removeFrontmatterKey } from './plan-adopt-branch.mjs';

// A Blocked-by declaration line: optional `>` quote prefix, optional `**` bold, the
// canonical `Blocked-by` token (hyphenated), an OPTIONAL parenthetical qualifier, a
// MANDATORY `:` / `**` delimiter, then the text.
//
// The delimiter is mandatory (plan 2378 step 7). The prior form ended the token with a
// `(?=[:*\s]|$)` lookahead, which accepted a bare line-initial `Blocked-by` followed by
// a SPACE — so ordinary wrapped prose that happened to break the line right before the
// token parsed as a declaration. Corpus scan at filing time: 4 hits, ALL of them
// meta-plans ABOUT this machinery (2378 itself, plus archived 161 / 2166 / 2180) — i.e.
// the false-positive class was systematically aimed at exactly the plans that touch it.
// 2378 excluded ITSELF from the fable drain that way (`exclude: malformed`, "unparseable
// Blocked-by line: line IN PLACE by a later …"); backticking the token (`e66a9a7a29`)
// was a workaround, this is the gate. Requiring the delimiter rejects all four while
// still refusing the retired `**Blocked-by-plan:**` variant (next char `-` satisfies
// neither delimiter alternative), so the anti-`-date:`/`-operator:`-drift property the
// old lookahead provided is preserved.
//
// The parenthetical qualifier is NOT decoration — it is a corpus-attested declaration
// shape (`**Blocked-by (CLEARED):**`, `**Blocked-by (unblock: decision):**`,
// `**Blocked-by (soft):**`, `**Blocked-by (must land before the clean re-extract):**` —
// 14 archived plans at filing time). It must keep matching, which is precisely why the
// tightening is "token + optional qualifier + delimiter" and NOT the simpler "the char
// after the token must be `:` or `*`" (that shape would have silently stopped parsing
// every qualified declaration). Bounded `[^)\n]*` so a qualifier can never span lines.
// Side benefit: the qualifier is now EXCLUDED from the captured text (it used to leak
// in as `(CLEARED):** …`), so a qualifier's own words can no longer be misread as
// blocker content by referencedBlockerIds / hasNonPlanGate.
//
// Exported (plan 2180) solely so a test can assert this stays byte-identical to
// queue-drain.mjs's own independently-maintained copy of the same literal (the
// tandapp-sibling-adopt constraint documented on queue-drain.mjs's `ARCHIVE_COMPLETED_RX`
// prevents that file importing this one) — same precedent as ARCHIVE_COMPLETED_RX/
// STRIKETHROUGH_RX below. Both literals must be edited in lockstep.
export const BLOCKED_BY_LINE_RE =
  /^[ \t]*>?[ \t]*\*{0,2}Blocked-by(?:[ \t]*\([^)\n]*\))?(?:\*{1,2}:?|:\*{0,2})[ \t:]*(.*)$/gim;

// Non-plan revival gates. A Blocked-by line naming one of these is NOT safe to
// auto-promote even when its named plan-blockers have all archived — the operator /
// calendar / external trip still has to fire. By folder convention such plans live in
// waiting-{operator,date,trip}/, but this catches a mis-filed waiting-blocked/ plan.
// Deliberately narrow: a bare ISO date (e.g. "(477 promoted to ready/ 2026-06-12)")
// is NOT a gate — only a date with a calendar verb (`due`, `on/after`, `>=20xx`) is.
// NB: deliberately omits common English words that recur in blocker RATIONALE prose
// (e.g. "availability") — those would false-downgrade a cleanly-promotable plan to
// 'review'. The operator-availability case is already caught by the `operator` keyword.
const GATE_RE =
  /\b(operator|calendar|green-?light|approval|user[- ]reports?|cron|quarterly|annual(?:ly)?|seasonal|re-?arm)\b|\btrip(?:-condition)?\b|\b(?:on\/after|due|start on\/after|re-?run on\/after)\b|(?:>=|≥)\s*20\d{2}/i;

// Cost is NEVER a revival gate (plan 1065). Spend is governed solely by the
// 💰 Cost-forecast banner + the drain's pause-on->$5, never by Blocked-by. So a gate
// keyword that exists ONLY because of cost ("operator-gated on the ~$8-10 claude -p
// spend") must not hold a plan whose plan-blockers have all cleared — but a GENUINE
// non-cost decision ("operator must approve the new scope") must still gate, even when
// it sits next to cost language.
//
// We decide per CLAUSE (split on `.` `;` `,` `+` `&` `and` `plus`). For a clause that
// carries a gate keyword:
//   - no cost language in the clause            → a real gate (return true).
//   - cost language present → reduce the clause to its SUBSTANTIVE non-cost residue:
//     strip cost tokens + the cost-binding vocabulary (the gate keyword itself, the
//     spend-approval verbs, prepositions/stopwords) + punctuation; if a word of ≥3
//     letters survives, it is a non-cost decision object ("scope") → a real gate.
//     Only an EMPTY residue ("operator-gated on the spend" → nothing left) is cost-only.
// This biases to 'review' (the safe direction — a missed promote is benign; the lint
// surfaces it and a human moves it) and has no nested-quantifier backtracking (the prior
// COST_CLAUSE_RE was O(n²) — code-review wmct563vc).
const CLAUSE_SPLIT_RE = /[.;,+&]|\band\b|\bplus\b/i;
// Cost vocabulary — nouns/symbols denoting spend. Also used (non-global) to test a clause.
const COST_TOKEN_RE =
  /\$\s?\d|[~≈≃]\s*\$|\b(?:costs?|spend(?:ing|s)?|budget(?:ed|s)?|kr|sek|usd|eur|llm|claude\s*-?p|compute|tokens?|api|quota|credits?)\b/i;
// Words that merely BIND a gate keyword to a cost rationale — the gate keyword, the
// spend-approval verbs, and prepositions/stopwords. Removing these + the cost tokens
// leaves a clause's substantive non-cost content; an empty residue ⇒ cost-only.
const COST_BINDING_RE =
  /\b(?:operator|green-?light|greenlights?|approvals?|approve[ds]?|fund(?:s|ed|ing)?|gated?|gating|pays?|payment|authoriz\w*|sign-?offs?|the|an?|for|of|to|on|before|after|then|first|must|be|is|are|am|run|running|approx\w*|about|larger|extra|additional|once|when|pending|need(?:s|ed)?|require[ds]?|until)\b/i;
const COST_TOKEN_RE_G = new RegExp(COST_TOKEN_RE.source, 'gi');
const COST_BINDING_RE_G = new RegExp(COST_BINDING_RE.source, 'gi');

// `~~struck text~~` spans are semantically DELETED prose — a spec-sweep / board-pass
// "clears" a stale blocker by striking it through rather than erasing it (plan 2174:
// "~~2123~~ CLEARED (spec-sweep) — … Executable now."). Stripped here, at the single
// shared entry point, so every consumer (referencedBlockerIds, hasNonPlanGate) sees
// only live text: a struck plan id can never re-extract as a blocker, and a struck
// gate keyword ("~~operator must approve~~ CLEARED …") can never re-fire as a gate.
// Any UN-struck reference in the remainder still extracts/gates normally.
export const STRIKETHROUGH_RX = /~~[^~]*~~/g;

// The raw per-line scan, with NO frontmatter/tail scoping — the shared primitive
// both `blockedByLines` (scoped) and `tailOnlyBlockedByLines` (the tail-only
// complement, for the loud note) are built from, so the two can never disagree
// about what counts as a matched declaration line.
function rawBlockedByLines(text) {
  const out = [];
  for (const m of String(text || '').matchAll(BLOCKED_BY_LINE_RE)) out.push(m[1].trim());
  return out;
}

// `tailScopedBodyShared` (queue-drain.mjs's `tailScopedBody`) operates on a body (no
// frontmatter) and returns the RETAINED spans (every run of lines outside a
// close-out tail), joined back into one string — safe for BLOCKED_BY_LINE_RE
// specifically (unlike the operator-gate regexes queue-drain.mjs's own comment
// warns about): it is single-line-anchored (`^…$` per line, no cross-newline
// window), so a dropped-tail seam can never fabricate or tear apart a match the
// way a bounded cross-newline window could. This wrapper only adds the
// frontmatter-strip step (queue-drain.mjs's own callers already pass a pre-stripped
// body — see its `parsePlanMeta`) before delegating.
function tailScopedBody(content) {
  return tailScopedBodyShared(stripFrontmatter(String(content || '')));
}

/** Raw **Blocked-by:** declaration line texts (one per matched line) found in the
 * DRAINABLE body — frontmatter stripped, close-out-tail sections scoped out (plan
 * 2446) — BEFORE strikethrough stripping. The write-time lint (lint-stale-blocked.mjs)
 * needs the raw text to detect the `~~…~~` idiom itself, which blockedByText below
 * deletes. Takes RAW plan content; frontmatter/tail scoping happens at this ONE seam
 * so every consumer inherits it without a per-caller strip call. */
export function blockedByLines(content) {
  return rawBlockedByLines(tailScopedBody(content));
}

/** Blocked-by declaration line(s) present in the RAW content but dropped by
 * `blockedByLines`' tail scoping — i.e. a `**Blocked-by:**` line that sits inside a
 * `closeoutTailSpans` close-out tail, declaring a dependency of the deferred
 * operator-local follow-up rather than of the drainable body (plan 2446). Never
 * counted toward classification (see `blockedByLines`/`classifyBlocked`), but the
 * unsafe direction — an author mistakenly parking the plan's REAL blocker in a tail
 * — is answered with visibility: every consumer (done-worktree's promoteWaitingBlocked,
 * lint-stale-blocked.mjs, queue-drain.mjs's own twin) should print a loud note keyed
 * off this whenever it is non-empty, rather than silently trusting the tail.
 * A multiset diff (not a plain array subtract) so a line duplicated verbatim both
 * inside and outside a tail is still counted correctly on each side.
 *
 * Delegates the actual diff to queue-drain.mjs's own `tailOnlyBlockedByLines` (plan
 * 2543) instead of keeping an independent copy of the same ~15-25 line algorithm —
 * only the frontmatter strip (this file's own responsibility; queue-drain.mjs's
 * callers already pass a pre-stripped body) happens here. */
export function tailOnlyBlockedByLines(content) {
  const body = stripFrontmatter(String(content || ''));
  return tailOnlyBlockedByLinesShared(body);
}

/**
 * Replace the FIRST **Blocked-by:** declaration line's raw text (RAW content,
 * frontmatter left intact) with whatever `buildReplacement(oldLine)` returns, where
 * `oldLine` is that line's exact original text (no trailing newline — `$` in
 * BLOCKED_BY_LINE_RE's multiline mode never consumes it). The one MUTATING
 * capability this file adds beside its read-side extractors (blockedByLines /
 * classifyBlocked / tailOnlyBlockedByLines), for a caller that must rewrite a
 * plan's Blocked-by line in place rather than merely classify it — done-worktree's
 * promoteWaitingBlocked (plan 3975): an unblocked plan's stale Blocked-by line is
 * either struck through in place (routed to pending-approval/, awaiting a spec-pass)
 * or rewritten to name the ready/-gate that now holds it (routed to
 * waiting-operator/), rather than left to sleep in waiting-blocked/.
 *
 * Mirrors the REPLACE branch of move-plan.mjs's own rewriteBlockedByHeader
 * (`BLOCKED_RX.test(content) ? content.replace(BLOCKED_RX, line) : …`) without
 * importing move-plan.mjs into the close-out spine (plan 3975 execution notes: the
 * spine must not pull in the whole move-plan.mjs command module for one helper).
 * No anchor-insertion branch is needed here — unlike rewriteBlockedByHeader, which
 * must also handle a body with NO existing Blocked-by line, every candidate this is
 * called for already carries at least one matched line: classifyBlocked only
 * classes a plan 'review'/'promotable' after extracting its ids FROM a Blocked-by
 * line in the first place.
 *
 * Only the FIRST matched line is rewritten (a body carrying a second Blocked-by
 * line is a pre-existing authoring oddity this promoter did not create and does not
 * attempt to also fix); content is returned byte-identical when no Blocked-by line
 * is present at all.
 *
 * FRONTMATTER-SCOPED (review fix F3, plan 3975 round 1): every other reader in this
 * file scopes to the drainable body first (blockedByLines -> tailScopedBody ->
 * stripFrontmatter), but this mutating helper used to run BLOCKED_BY_LINE_RE over the
 * RAW content — so on a body whose YAML `summary:` block scalar happens to quote a
 * `**Blocked-by:**`-shaped line (an indented line under `summary: |`/`summary: >`
 * matches the line-anchored regex regardless of indentation, same frontmatter-shadow
 * class plan 2360/2368 named for the read-side matchers), the "first match" could land
 * INSIDE frontmatter instead of on the real body declaration — silently corrupting the
 * YAML instead of rewriting the plan's actual Blocked-by line. The frontmatter block is
 * split off via the shared `splitFrontmatter` (same seam `stripFrontmatter` above uses)
 * and reattached byte-identical; only the body half is scanned/rewritten.
 * @param {string} content raw plan content
 * @param {(oldLine:string)=>string} buildReplacement given the full matched old
 *   line (no trailing newline), returns its replacement (also no trailing newline)
 * @returns {string}
 */
export function rewriteFirstBlockedByLine(content, buildReplacement) {
  const { prefix, body } = splitFrontmatter(String(content || ''));
  let done = false;
  const newBody = body.replace(BLOCKED_BY_LINE_RE, (m) => {
    if (done) return m;
    done = true;
    return buildReplacement(m);
  });
  return prefix + newBody;
}

// The join+strip step shared by blockedByText (below) and classifyBlocked (plan
// 2543 — classifyBlocked already has its Blocked-by lines in hand by the time it
// needs the text form, so it calls this directly instead of going back through
// blockedByText/blockedByLines and re-deriving the same lines from content).
function textFromLines(lines) {
  return lines.join(' ').replace(STRIKETHROUGH_RX, ' ').trim();
}

/** All **Blocked-by:** declaration lines (text after the token, tail-scoped per
 * `blockedByLines`), joined by ' ', with `~~struck~~` spans stripped. Takes raw
 * plan content. */
export function blockedByText(content) {
  return textFromLines(blockedByLines(content));
}

/** True iff a `~~struck~~` span in the raw Blocked-by line(s) contains a plan-id-
 * shaped token (\d{3,}) — i.e. a blocker WAS named there, just correctly cleared,
 * as opposed to a line that never named a plan id at all (a pure trip/calendar
 * gate). classifyBlocked below uses this to tell "the only blocker was struck but
 * a live non-plan gate remains" (should still surface, plan 2174 review fix) apart
 * from "this line is not our concern" (a genuinely id-less gate/trip line).
 * Operates on already-extracted lines (plan 2543) — see classifyBlocked. */
function struckPlanIdInLines(lines) {
  for (const line of lines) {
    for (const m of line.matchAll(STRIKETHROUGH_RX)) {
      if (/\d{3,}/.test(m[0])) return true;
    }
  }
  return false;
}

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
const ID_TOKEN_RX = /\b\d{3,}\b/g;

// `plan`/`plans` or `#` immediately preceding an id, or a `NNNN-Category-slug`
// basename shape — the only cues that ground a numeral sitting INSIDE a parenthetical
// aside (design A, plan 2417). A parenthetical is where the corpus's genuine phantoms
// live — a record-id list ("(SE records 291/427/459/552/787)"), a citation
// ("(plan-2299 precedent)"), a bare date ("(CMA Dec 2026)") — so a bare uncued numeral
// there does not ground even though one at the declaration's TOP LEVEL does (below).
const CUE_BEFORE_RX = /(?:\bplans?\b|#)\s*$/i;
const BASENAME_AFTER_RX = /^-[A-Za-z]/;
// A separator continuing a cued list within ONE parenthetical ("plans 2201 and 2202
// land first", "plans 2201, 2202, 2203") — sonnet-review CONFIRMED finding: the plural
// `plans?` cue was written to anticipate a list, but nothing chained past the first id.
const LIST_CONTINUE_RX = /^\s*(?:[-,+]|and)\s*$/i;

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

// EVERY parenthetical span's own text, at EVERY nesting depth, plus whether the text
// immediately BEFORE its own `(` (in the enclosing context) is itself a `plan[s]?`/`#`
// cue — sonnet-review CONFIRMED finding: a naive single-pass `/\(([^()]*)\)/g` only
// ever matches the innermost, non-nested groups, so an OUTER paren wrapping a nested
// one (`(plan 5551 (see plan-5552-slug)))`) never surfaces at all, AND a cue that sits
// just outside a nested paren ("plan (2199)") is invisible to a check scoped to the
// paren's own interior text alone. Collect the innermost matches (recording each one's
// enclosing-cue flag from its position in the CURRENT pass's text), blank them out
// (same-length, so an enclosing paren's own parens survive intact), and repeat until no
// `(...)` remains; each pass exposes the next level out.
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

// Cued ids within ONE parenthetical span: an id cued by `plan[s]?`/`#`/a basename
// within the span's own text, OR (only for the span's first id) by a `plan[s]?`/`#`
// cue sitting just outside the paren itself (`cuedByEnclosing`) — plus any id chained
// to either via `,`/`+`/`-`/`and` (design A's list form, scoped to this one aside).
function cuedIdsInSpan({ text: spanText, cuedByEnclosing }) {
  const ids = [];
  const nums = [...spanText.matchAll(ID_TOKEN_RX)];
  let chainOpen = false;
  for (let i = 0; i < nums.length; i++) {
    const m = nums[i];
    if (isCuedAt(spanText, m.index, m[0].length) || (i === 0 && cuedByEnclosing)) {
      ids.push(m[0]);
      chainOpen = true;
      continue;
    }
    if (
      chainOpen &&
      LIST_CONTINUE_RX.test(spanText.slice(nums[i - 1].index + nums[i - 1][0].length, m.index))
    ) {
      ids.push(m[0]);
      continue;
    }
    chainOpen = false;
  }
  return ids;
}

/**
 * Design A (plan 2417, ruled at spec-pass): count a numeral on ONE Blocked-by
 * declaration line only when it is INTRODUCED as a plan reference. At the
 * declaration's TOP LEVEL (outside any parenthetical aside) every numeral counts — the
 * whole point of a Blocked-by line is to name its blocker(s), and the corpus routinely
 * does so without repeating "plan" for every id ("the covering refreshes: 1055 ... +
 * 1541 ...", "1551/1552/1554 ready, 1917 waiting-blocked on 1551, ..."). INSIDE a
 * parenthetical aside — at ANY nesting depth — a numeral only counts when explicitly
 * cued by `plan[s]?`/`#`/a `NNNN-Category-slug` basename, or chained to such a cue via
 * a list separator — that is where the corpus's genuine phantoms live (a record-id
 * list, a source-line citation, a bare date), and stripping code spans + ISO dates
 * first (design B) removes the rest (the 2403 false-positive class this plan fixes).
 * Operates on one already-strikethrough-stripped line at a time.
 * @param {string} rawLine one entry from blockedByLines (pre-strikethrough-strip)
 * @returns {string[]} ids in the order found (dupes allowed; caller dedupes)
 */
function lineBlockerIds(rawLine) {
  const text = rawLine
    .replace(STRIKETHROUGH_RX, ' ')
    .replace(CODE_SPAN_RX, ' ')
    .replace(ISO_DATE_RX, ' ')
    .replace(JOINED_NAME_TOKEN_RX, ' ')
    .replace(DATE_YEAR_RX, ' ');
  const ids = [...stripParens(text).matchAll(ID_TOKEN_RX)].map((m) => m[0]);
  for (const span of allParenSpans(text)) ids.push(...cuedIdsInSpan(span));
  return ids;
}

/**
 * Plan ids (3+-digit strings) referenced as blockers, bounded to the Blocked-by
 * line(s), grammar-gated (design A above) and GROUNDED: a candidate counts only if
 * `isPlanId(id)` is true, so prose noise that still happens to sit in a cued position
 * never resolves to a phantom blocker. The plan's own id (`selfId`) is excluded — a
 * plan that names itself in third person inside its Blocked-by line ("438 is the
 * residual-cohort signal") is not its own blocker.
 * @param {string} content raw plan content (frontmatter optional — stripped, and
 *   close-out-tail sections scoped out, by `blockedByLines` at plan 2446's seam)
 * @param {(id:string)=>boolean} isPlanId
 * @param {string|null} [selfId]
 * @returns {string[]} sorted unique ids
 */
// Shared by referencedBlockerIds (below) and classifyBlocked (plan 2543), which
// already has its Blocked-by lines in hand and passes them here directly instead
// of routing back through blockedByLines(content) a second time.
function idsFromLines(lines, isPlanId, selfId) {
  const ids = new Set();
  for (const rawLine of lines) {
    for (const id of lineBlockerIds(rawLine)) {
      if (id !== selfId && isPlanId(id)) ids.add(id);
    }
  }
  return [...ids].sort((a, b) => Number(a) - Number(b));
}
export function referencedBlockerIds(content, isPlanId, selfId = null) {
  return idsFromLines(blockedByLines(content), isPlanId, selfId);
}

/**
 * Plan 4357: true iff a Blocked-by TEXT (the `--blocked-by` argument, or a Blocked-by line's
 * body) names at least one real plan — an id the SAME extractor the promoter reads
 * (`idsFromLines` / `lineBlockerIds`) yields, that `isPlanId` grounds, and that is not the
 * plan's own id. A `waiting-blocked/` plan whose line fails this can never be promoted by
 * `promoteWaitingBlocked` (it matches on plan ids only), so writers refuse it. Extra condition
 * text beside an id is fine: the rule is "at least one plan id", not "only plan ids".
 * @param {string|string[]} text one text, or an array of separate Blocked-by lines
 * @param {(id:string)=>boolean} isPlanId
 * @param {string|null} [selfId]
 */
export function blockedByNamesPlan(text, isPlanId, selfId = null) {
  // an ARRAY is judged line by line (the promoter's shape), never joined into one raw line
  const lines = Array.isArray(text) ? text.map(String) : [String(text ?? '')];
  return idsFromLines(lines, isPlanId, selfId).length > 0;
}

/**
 * True if any Blocked-by line carries a non-plan revival gate that is NOT purely
 * cost-motivated. A gate keyword that survives stripping every cost clause is a
 * genuine operator/calendar/trip hold; one that does not was cost-only — and cost is
 * never a blocker (plan 1065), so it does not gate. Takes raw plan content.
 */
// The gate-detection logic, factored out so classifyBlocked (plan 2543) can run it
// against a `textFromLines` result it builds from its own already-extracted lines,
// instead of hasNonPlanGate re-deriving the lines from content via blockedByText.
function gateFromText(text) {
  if (!GATE_RE.test(text)) return false; // no gate keyword anywhere → not a gate
  for (const clause of text.split(CLAUSE_SPLIT_RE)) {
    if (!GATE_RE.test(clause)) continue; // this clause carries no gate keyword
    if (!COST_TOKEN_RE.test(clause)) return true; // gate keyword, no cost → a real gate
    // gate keyword + cost in one clause: real iff a non-cost decision object survives.
    const residue = clause
      .replace(COST_TOKEN_RE_G, ' ')
      .replace(COST_BINDING_RE_G, ' ')
      .replace(/[^a-zA-Z\s]/g, ' ');
    if (residue.split(/\s+/).some((w) => w.length >= 3)) return true;
    // else: empty residue ⇒ the gate keyword was purely cost-motivated; keep scanning.
  }
  return false;
}
export function hasNonPlanGate(content) {
  return gateFromText(blockedByText(content));
}

// A **Status:** line carrying the ✅ COMPLETED stamp done-worktree's normal
// archive close-out writes — ported verbatim (plan 1836) from queue-drain.mjs's
// ARCHIVE_COMPLETED_RX so the two never drift. `archive/` holds plans that are
// "shipped OR closed" (docs/coord/plan-lanes.md § The lane set) —
// mere archive/ presence does NOT prove the blocking WORK landed: a plan can be
// archived 🗄️ SUPERSEDED / abandoned without ever shipping. Only this exact
// stamp counts as "shipped"; anything else (SUPERSEDED, a stray non-terminal
// row, or no Status line at all) is conservatively "closed, not shipped".
export const ARCHIVE_COMPLETED_RX = /^\*\*Status:\*\*\s*✅\s*COMPLETED\b/im;

// plan 4502 S1: the ✅ COMPLETED stamp alone is not proof the blocking WORK was delivered —
// done-worktree stamps it on EVERY archive (plan-body-state's stampArchivedStatus), so a plan
// whose land carried none of its promised work still read "shipped" (the 3945 → 3925 incident:
// 3945 carried 🟥 SEED-WRITE: YES, yet its merge touched no seed path, and 3925 auto-promoted
// to ready/ on it). The land spine now records an OBJECTIVE delivery fact derived from the land
// diff at archive time, as the frontmatter key below: `delivered`, `not-delivered`, or
// `unverified` (the project could not establish delivery — fail closed, treated exactly like
// `not-delivered`, so an undeterminable land never regains the legacy meaning). An absent
// key is LEGACY (every archive before plan 4502, or a land whose project layer records no fact)
// and keeps the old meaning — history is never re-judged (S3).
export const DELIVERY_KEY = 'delivery';
export const DELIVERY_DELIVERED = 'delivered';
export const DELIVERY_NOT_DELIVERED = 'not-delivered';
export const DELIVERY_UNVERIFIED = 'unverified';
const DELIVERY_FACTS = new Set([DELIVERY_DELIVERED, DELIVERY_NOT_DELIVERED, DELIVERY_UNVERIFIED]);

/** The archived plan's recorded delivery fact (`delivered` / `not-delivered` / `unverified`), or
 * null when the frontmatter carries none (legacy). Any other value reads as null — an unknown
 * spelling must not hold a dependent, and only the land spine writes this key. */
export function readDeliveryFact(content) {
  const v = readFrontmatterKey(String(content || ''), DELIVERY_KEY)
    .trim()
    .toLowerCase();
  return DELIVERY_FACTS.has(v) ? v : null;
}

/** `content` with the land spine's delivery fact recorded in its frontmatter. Write-once: a body
 * that already carries a valid fact is returned unchanged (a close-out re-run after a partial
 * crash must not re-judge a fact an earlier run of the SAME land recorded), and a null fact (no
 * project layer / undeterminable) writes nothing — absence is the legacy meaning. */
export function withDeliveryFact(content, fact) {
  if (!DELIVERY_FACTS.has(fact)) return content;
  if (readDeliveryFact(content) !== null) return content;
  return upsertFrontmatterKey(content, DELIVERY_KEY, fact);
}

/** True iff the archived plan's land was recorded as NOT delivering its promised work, or as
 * unable to prove it did (`unverified`, fail closed). */
export function isUndeliveredArchiveContent(content) {
  const fact = readDeliveryFact(content);
  return fact === DELIVERY_NOT_DELIVERED || fact === DELIVERY_UNVERIFIED;
}

/** True iff an archived plan's raw body content carries the shipped stamp AND its land was not
 * recorded `delivery: not-delivered|unverified` (plan 4502 S1 — legacy archives without the
 * key still count as shipped). */
export function isShippedArchiveContent(content) {
  return ARCHIVE_COMPLETED_RX.test(String(content || '')) && !isUndeliveredArchiveContent(content);
}

/**
 * Build a lazy, memoized isShipped(id) predicate for classifyBlocked from a
 * plan-id→relative-path map and a content reader — an archived file's content
 * is read AT MOST ONCE, and only for ids actually looked up (classifyBlocked
 * only calls isShipped for ids whose statusOf(id) === 'archive'). Shared by
 * done-worktree.mjs's promoteWaitingBlocked and lint-stale-blocked.mjs so
 * neither hand-rolls its own read+cache for the same shipped-content check.
 * @param {Map<string,string>} relById  plan id -> tracked relative path
 * @param {(rel:string)=>string} readFile  reads a rel path to its raw content
 * @returns {(id:string)=>boolean}
 */
export function makeArchiveIsShipped(relById, readFile) {
  return makeArchiveContentPredicate(relById, readFile, isShippedArchiveContent);
}

/**
 * The plan-4502 twin of makeArchiveIsShipped: a lazy, memoized `isUndelivered(id)` — true iff
 * the archived plan's frontmatter records `delivery: not-delivered`. NOT a second shipped gate
 * (makeArchiveIsShipped already folds the fact in); the promoter reads it only to ROUTE a
 * dependent whose remaining blockers are exactly such archives to waiting-operator/, instead of
 * leaving it asleep in waiting-blocked/ with nothing left that could ever wake it.
 * @param {Map<string,string>} relById  plan id -> tracked relative path
 * @param {(rel:string)=>string} readFile  reads a rel path to its raw content
 * @returns {(id:string)=>boolean}
 */
export function makeArchiveIsUndelivered(relById, readFile) {
  return makeArchiveContentPredicate(relById, readFile, isUndeliveredArchiveContent);
}

function makeArchiveContentPredicate(relById, readFile, test) {
  const cache = new Map();
  return function predicate(id) {
    if (cache.has(id)) return cache.get(id);
    let hit = false;
    const rel = relById.get(id);
    if (rel) {
      try {
        hit = test(readFile(rel));
      } catch {
        hit = false; // race with a concurrent archive move, or unreadable — stay conservative
      }
    }
    cache.set(id, hit);
    return hit;
  };
}

/**
 * Classify a waiting-blocked plan against the current plan corpus.
 * @param {string} content raw plan content (frontmatter optional, close-out-tail
 *   Blocked-by lines scoped out — see `blockedByLines`, plan 2446's seam)
 * @param {(id:string)=>(string|null)} statusOf  folder of plan `id` ('archive',
 *   'ready', 'in-progress', 'waiting-*'), or null/'' if no such plan exists.
 * @param {string|null} [selfId]  this plan's own id (excluded from its blockers)
 * @param {(id:string)=>boolean} [isShipped]  for an id whose statusOf(id) is
 *   'archive', true iff that archived plan actually SHIPPED the blocking work
 *   (carries the `**Status:** ✅ COMPLETED` stamp) rather than being archived
 *   closed/superseded/abandoned without shipping (plan 1836). Archive presence
 *   alone does NOT prove the work landed. Defaults to `() => false` — the
 *   STRICT fail-safe: a caller that omits this predicate never silently
 *   regains the pre-1836 loose "any archive/ = cleared" behaviour; it must
 *   explicitly wire shipped-detection to get any archived blocker to clear.
 * @returns {{kind:'none'|'blocked'|'promotable'|'review', ids:string[], openIds:string[], gate:boolean}}
 *   none       — no plan-id blockers (e.g. a pure trip/calendar gate); not our concern
 *   blocked    — ≥1 named blocker still open (not archived, or archived-not-shipped)
 *   promotable — every named blocker archived-and-shipped AND no non-plan gate → safe to auto-mv
 *   review     — every named blocker archived-and-shipped BUT a non-plan gate remains → surface, don't move
 */
export function classifyBlocked(content, statusOf, selfId = null, isShipped = () => false) {
  // plan 2543: the tail-scoped Blocked-by lines are computed ONCE here (blockedByLines
  // -> tailScopedBody -> closeoutTailSpans) and threaded through idsFromLines/
  // gateFromText/struckPlanIdInLines below, instead of each of referencedBlockerIds/
  // hasNonPlanGate/hasStruckPlanIdToken independently re-deriving them from `content`
  // (previously 2-3x per call depending on branch).
  const lines = blockedByLines(content);
  const ids = idsFromLines(lines, (id) => statusOf(id) != null, selfId);
  if (ids.length === 0) {
    // plan 2174 review fix: a struck plan-id blocker strips out of `ids` just like a
    // genuinely id-less line, but the two are NOT the same — a struck-but-cleared
    // blocker sitting next to a live, un-struck non-plan gate ("~~2123~~ operator must
    // re-approve scope") must still surface as 'review', not silently vanish to 'none'
    // (before stripping existed, ids would have included 2123, hasNonPlanGate would
    // have run, and this would already have been 'review'). Only a line that NEVER
    // named a plan id at all — the genuine "pure trip/calendar gate, not our concern"
    // case this early return exists for — stays 'none'.
    const gate = gateFromText(textFromLines(lines));
    if (gate && struckPlanIdInLines(lines)) return { kind: 'review', ids, openIds: [], gate };
    return { kind: 'none', ids, openIds: [], gate: false };
  }
  const openIds = ids.filter((id) => !(statusOf(id) === 'archive' && isShipped(id)));
  const gate = gateFromText(textFromLines(lines));
  if (openIds.length > 0) return { kind: 'blocked', ids, openIds, gate };
  return { kind: gate ? 'review' : 'promotable', ids, openIds: [], gate };
}

// ── The blockedBy / blockedReason FRONTMATTER MIRROR (plan 4324) ─────────────────────────────
//
// A plan resting in waiting-blocked/ shows what it waits on in its frontmatter (the Obsidian /
// VS Code "Properties" block), so the operator need not scroll to the body's `**Blocked-by:**`
// line. The body line stays the ONE source of truth (the ~30 readers above key on it); these
// two keys are a GENERATED MIRROR of it, the same pattern as stamp-plan-seedwrite.mjs's
// `seedWrite` mirror of the SEED-WRITE banner:
//
//   blockedBy:     ["[[<blocker basename>]]", …] — one quoted Obsidian wikilink per plan id the
//                  live Blocked-by line names, resolved to that plan's CURRENT basename (no
//                  `.md`) across every status folder including archive/. Obsidian resolves a
//                  wikilink by basename, so the link survives the blocker changing folders.
//                  An id no tracked plan file claims (or that two different files claim) is
//                  written as `"[[<id>]]"` and listed in `unresolvedIds` for the caller to
//                  report. A live line naming NO plan id (a pure external gate) is written as
//                  an EMPTY list `[]`, never omitted — so "both keys present" always means
//                  exactly "waiting-blocked/ with a live Blocked-by line" (one predicate for the
//                  drift check and the Obsidian column alike).
//   blockedReason: the live Blocked-by text, `~~struck~~` spans and markdown emphasis removed,
//                  one line, capped at BLOCKED_REASON_MAX characters with an ellipsis.
//
// "Live" = a declaration line (blockedByLines: frontmatter and close-out tails already scoped
// out) with text left after its `~~struck~~` spans are removed that does not self-declare
// cleared (`none` / `resolved` / `cleared` leading token — CLEARED_DECLARATION_RX below).
//
// Both keys are REMOVED from a plan outside waiting-blocked/ (any other status folder) and from
// a waiting-blocked/ plan with no live Blocked-by line. Every writer that moves a plan into or
// out of waiting-blocked/, or rewrites its Blocked-by line, calls `syncBlockedByMirror` below —
// none re-derives the mirror — and `scripts/stamp-blocked-by.mjs --check` is the corpus-wide
// drift backstop (it is also what catches a BLOCKER being renamed, which changes the basename a
// dependent's wikilink must carry; see that script's header for why a rename is not chased from
// the rename paths themselves).
//
// Plan-id extraction is the SAME design-A grammar every other consumer uses (`idsFromLines`,
// plan 2417: top-level numerals count, a parenthetical numeral only when cued) — run with an
// accept-all grounding predicate, so a named id that matches no plan file is surfaced as
// unresolved instead of silently vanishing from the mirror.

// A declaration line whose live text (struck spans already removed) LEADS with a
// cleared-declaration token is inert: the runbook's own cleared-line template
// (`**Blocked-by:** none — <id> landed <date> (<evidence>).`), `RESOLVED — …`, and the
// strike-then-annotate idiom (`~~2123~~ CLEARED …`, whose live remainder leads with CLEARED).
// The ONE copy: lint-stale-blocked.mjs imports it (its inert-line skip). queue-drain.mjs keeps its
// own BLOCKED_NONE_RX / BLOCKED_CLEARED_RX on purpose — different semantics (`n/a` and a bare dash
// count, `resolved` does not, and `cleared` is judged only AFTER id extraction).
// Leading-anchored so evidence prose
// that merely mentions the word never reads as a clearance.
export const CLEARED_DECLARATION_RX = /^(?:none|resolved|cleared)\b/i;

export const BLOCKED_BY_KEY = 'blockedBy';
export const BLOCKED_REASON_KEY = 'blockedReason';
export const BLOCKED_REASON_MAX = 160;

/** The mirror's one-line reason text: the live Blocked-by text (already `~~struck~~`-stripped by
 * `textFromLines`) with markdown emphasis markers removed, whitespace collapsed, and capped at
 * `max` code points (an ellipsis replaces the overflow). Code points, not UTF-16 units, so a cap
 * can never split an emoji's surrogate pair. */
export function blockedReasonFromText(text, max = BLOCKED_REASON_MAX) {
  const flat = String(text || '')
    .replace(/\*\*|__/g, '')
    .replace(/\*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(flat);
  if (chars.length <= max) return flat;
  return `${chars
    .slice(0, max - 1)
    .join('')
    .trimEnd()}…`;
}

/** Build an `id -> current basename (no .md)` resolver over a list of tracked plan paths (the
 * `git ls-files docs/superpowers/plans/*.md` shape; any folder, archive/ included). The id a
 * basename claims is read by build-index-lib's `claimedIdOfBasename` (the one shared rule, which
 * also refuses a dateless legacy `2026-05-17-x.md` basename). An id claimed by two DIFFERENT
 * basenames resolves to null (ambiguous — never guess). */
export function makePlanBasenameResolver(planRels) {
  const byId = new Map();
  for (const rel of planRels || []) {
    const file = String(rel).trim().split('/').pop();
    if (!file.endsWith('.md')) continue;
    const id = claimedIdOfBasename(file);
    if (!id) continue;
    if (!byId.has(id)) byId.set(id, new Set());
    byId.get(id).add(file.slice(0, -'.md'.length));
  }
  const resolve = (id) => {
    const hits = byId.get(String(id));
    return hits && hits.size === 1 ? [...hits][0] : null;
  };
  // plan 4357: `has` = "some tracked plan file claims this id" (ambiguous ids included) — the
  // `isPlanId` a writer passes to the shared extractor.
  resolve.has = (id) => byId.has(String(id));
  return resolve;
}

/** The LIVE Blocked-by declaration lines of raw plan content: `blockedByLines` minus any line
 * that is empty once its struck spans are removed or that self-declares cleared
 * (CLEARED_DECLARATION_RX). The ONE liveness notion the mirror, `stamp-blocked-by --check` and
 * edit-plan's write-time rule share. */
export function liveBlockedByLines(content) {
  return blockedByLines(content).filter((line) => {
    const live = textFromLines([line]);
    return live && !CLEARED_DECLARATION_RX.test(live);
  });
}

/**
 * Compute the mirror a plan SHOULD carry, or null when it should carry none.
 * @param {string} content raw plan content
 * @param {object} opts
 * @param {string} opts.folder   the plan's status folder (first segment under plans/; a category
 *   subfolder does not change it — `waiting-blocked/infra/x.md` is `waiting-blocked`)
 * @param {string|null} [opts.selfId] the plan's own id (never its own blocker)
 * @param {(id:string)=>(string|null)} [opts.resolveBasename] id → current basename; only called
 *   when a mirror is actually needed
 * @param {(id:string)=>boolean} [opts.isPlanId] grounds each candidate id (plan 4357); an id it
 *   rejects is not emitted into `blockedBy`. Defaults to accept-all.
 * @returns {null | {blockedBy:string[], blockedReason:string, unresolvedIds:string[]}}
 */
export function computeBlockedByMirror(
  content,
  { folder, selfId = null, resolveBasename = () => null, isPlanId = () => true } = {},
) {
  if (folder !== WAITING_BLOCKED_FOLDER) return null;
  // LIVE declaration lines only: a line that is empty once its struck spans are removed, or
  // that self-declares cleared (CLEARED_DECLARATION_RX), names nothing this plan waits on.
  const lines = liveBlockedByLines(content);
  const text = textFromLines(lines);
  if (!lines.length || !text) return null; // no LIVE line at all
  const unresolvedIds = [];
  // plan 4357: only ids that pass `isPlanId` are EMITTED (a pass id such as `20260929` from
  // `pass 20260929-f1453a` is not a plan and must never become a wikilink); a rejected id is
  // still reported in `unresolvedIds`.
  const blockedBy = [];
  for (const id of idsFromLines(lines, () => true, selfId)) {
    if (!isPlanId(id)) {
      unresolvedIds.push(id);
      continue;
    }
    const base = resolveBasename(id);
    if (!base) unresolvedIds.push(id);
    blockedBy.push(`[[${base || id}]]`);
  }
  return { blockedBy, blockedReason: blockedReasonFromText(text), unresolvedIds };
}

// YAML flow-sequence of JSON-quoted strings — a JSON string is a valid YAML double-quoted
// scalar, and the brackets inside `"[[…]]"` are then plain text, never YAML syntax.
function yamlStringList(items) {
  return `[${items.map((s) => JSON.stringify(s)).join(', ')}]`;
}

/**
 * THE one writer-side entry point: return `content` with its blockedBy / blockedReason keys
 * brought into agreement with its body and folder (set, updated, or removed). Pure and
 * idempotent. A strip never fabricates a frontmatter block; a plan that needs a mirror but has
 * no block gets a fresh one (build-index-lib's upsertFrontmatterKey contract — every real plan
 * already has one).
 * @param {string} content
 * @param {object} opts
 * @param {string} opts.folder   status folder the plan will occupy AFTER this write
 * @param {string} [opts.basename] the plan's own file basename — its claimed id (build-index-lib's
 *   `claimedIdOfBasename`, the same raw form the extractor yields) is excluded from its blockers
 * @param {string|null} [opts.selfId] explicit own id; overrides `basename`
 * @param {string[]|(()=>string[])} [opts.planRels] tracked plan paths for basename resolution —
 *   a thunk is only invoked when a mirror is actually written (so a strip costs no `ls-files`)
 * @returns {{content:string, changed:boolean, mirror:ReturnType<typeof computeBlockedByMirror>}}
 */
export function syncBlockedByMirror(
  content,
  { folder, basename = null, selfId = null, planRels = [] } = {},
) {
  const src = String(content ?? '');
  const ownId =
    selfId ?? (basename ? claimedIdOfBasename(String(basename).split('/').pop()) : null);
  let resolver = null;
  const resolveBasename = (id) => {
    if (!resolver)
      resolver = makePlanBasenameResolver(typeof planRels === 'function' ? planRels() : planRels);
    return resolver(id);
  };
  const isPlanId = (id) => {
    resolveBasename(id); // builds the resolver on first use
    return resolver.has(id);
  };
  const mirror = computeBlockedByMirror(src, {
    folder,
    selfId: ownId,
    resolveBasename,
    isPlanId,
  });
  // plan 5364 (Finding 8): a justified exception to stampFrontmatterAxis (stamp-lib.mjs). That
  // is the atomic one-plan commit+push spine that refuses in-progress/ and archive/; this is a
  // PURE string transform shared by move-plan, edit-plan, the close-out promoter and the
  // corpus-wide --check/--apply of stamp-blocked-by.mjs, which must cover every status folder
  // (a key left behind in archive/ is drift). The frontmatter write cannot adopt the spine.
  let out = src;
  if (mirror) {
    // gpt-review 2b6208: upsert replaces only the FIRST `key:` line, so a hand-duplicated key
    // would keep a stale second copy (and a drift check comparing only the first would call it
    // clean). Collapse each key to ONE line first — removing the earlier copies, keeping the last
    // one's position — then upsert rewrites that line in place.
    for (const key of [BLOCKED_BY_KEY, BLOCKED_REASON_KEY]) {
      while (frontmatterKeyCount(out, key) > 1) out = removeFrontmatterKey(out, key);
    }
    out = upsertFrontmatterKey(out, BLOCKED_BY_KEY, yamlStringList(mirror.blockedBy));
    out = upsertFrontmatterKey(out, BLOCKED_REASON_KEY, JSON.stringify(mirror.blockedReason));
  } else {
    for (const key of [BLOCKED_BY_KEY, BLOCKED_REASON_KEY]) {
      while (frontmatterKeyCount(out, key) > 0) out = removeFrontmatterKey(out, key);
    }
  }
  return { content: out, changed: out !== src, mirror };
}

// How many `<key>:` lines the leading frontmatter block carries (0 with no block). Same fence
// rule (frontmatterEnd) and `^key:` line shape as upsertFrontmatterKey/removeFrontmatterKey, so
// the three can never disagree on which line counts as the key's line.
function frontmatterKeyCount(content, key) {
  const lines = content.split(/\r?\n/);
  const end = frontmatterEnd(lines);
  if (end === -1) return 0;
  let n = 0;
  for (let i = 1; i < end; i++) if (lines[i].startsWith(`${key}:`)) n++;
  return n;
}

/** Remove both mirror keys — the move-OUT-of-waiting-blocked/ shorthand for a writer that knows
 * its destination is not waiting-blocked/ (done-worktree's close-out promoter). Equivalent to
 * `syncBlockedByMirror(content, { folder: <any other folder> }).content`. */
export function stripBlockedByMirror(content) {
  return syncBlockedByMirror(content, { folder: '' }).content;
}
