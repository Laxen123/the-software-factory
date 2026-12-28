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
  readFrontmatterScalar,
  hasFrontmatterKey,
  WAITING_BLOCKED_FOLDER,
} from './build-index-lib.mjs';
import {
  tailScopedBody as tailScopedBodyShared,
  tailOnlyBlockedByLines as tailOnlyBlockedByLinesShared,
  resolveFoldChain,
  readFoldTarget,
} from './queue-drain.mjs';
// Plan 6923: the ONE reader of a Blocked-by line's ids, shared with queue-drain (a leaf both import).
import { blockerIdsOfLine } from './blocker-ids.mjs';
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

/**
 * Plan ids (3+-digit strings) referenced as blockers, bounded to the Blocked-by
 * line(s), id-rule-gated (`blockerIdsOfLine`, blocker-ids.mjs) and GROUNDED: a candidate counts only if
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
    for (const id of blockerIdsOfLine(rawLine.replace(STRIKETHROUGH_RX, ' '))) {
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
 * (`idsFromLines` / `blockerIdsOfLine`) yields, that `isPlanId` grounds, and that is not the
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

// plan 8053: the ONE sanctioned change of a recorded fact. `done-worktree.mjs --correct-delivery`
// (scripts/coord/land/correct-delivery.mjs) turns `not-delivered|unverified` into `delivered`
// only after a proof check, and records what it changed under this key, a double-quoted JSON
// object (old value, date, session, merge, proof kind, source revision). Both keys are owned by
// that command (plan-record LIFECYCLE_STAMP_OWNERS), so a generic edit cannot write either.
export const DELIVERY_CORRECTED_KEY = 'deliveryCorrected';

/** The recorded correction (the parsed object), or null when the plan carries none. A value
 * that is present but unreadable reads as `{ unreadable: true }`, never as "no correction", so a
 * second correction cannot slip past a damaged first one. */
export function readDeliveryCorrection(content) {
  const text = String(content || '');
  if (!hasFrontmatterKey(text, DELIVERY_CORRECTED_KEY)) return null;
  try {
    const value = JSON.parse(readFrontmatterScalar(text, DELIVERY_CORRECTED_KEY));
    return value && typeof value === 'object' && !Array.isArray(value)
      ? value
      : { unreadable: true };
  } catch {
    return { unreadable: true };
  }
}

/**
 * plan 8053: `content` with its undelivered fact corrected to `delivered`, the correction record
 * and any extra frontmatter stamps the proof names (e.g. the report pointer). Pure; throws when
 * the body carries no `not-delivered|unverified` fact or already carries a correction, so a caller
 * that skipped its own checks still cannot write a second correction or upgrade a legacy body.
 * @param {string} content
 * @param {{ record: object, stamps?: Record<string,string> }} args
 */
export function correctDeliveryFact(content, { record, stamps = {} }) {
  if (!isUndeliveredArchiveContent(content))
    throw new Error(`correctDeliveryFact: the body records no not-delivered or unverified fact`);
  if (readDeliveryCorrection(content) !== null)
    throw new Error(`correctDeliveryFact: the body already records a delivery correction`);
  let next = upsertFrontmatterKey(content, DELIVERY_KEY, DELIVERY_DELIVERED, {
    preserveComment: false,
  });
  for (const [key, value] of Object.entries(stamps)) {
    next = upsertFrontmatterKey(next, key, value, { preserveComment: false });
  }
  return upsertFrontmatterKey(next, DELIVERY_CORRECTED_KEY, JSON.stringify(JSON.stringify(record)));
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

// plan 6442: a plan FOLDED into another one is archived with its work still to come — the work
// lands with the plan it was folded into. `move-plan <id> archive --folded-into <N>` records
// that as the `foldedInto` frontmatter key (S1: a key on the folded plan, never a rewrite of every
// dependent's Blocked-by list), so a folded blocker is judged by where its fold chain ends. The
// rule itself (resolveFoldChain, readFoldTarget) lives in queue-drain.mjs, which this file already
// imports and which cannot import this one. The fold's status line stays prose (S5) and decides
// nothing; hasFoldStatusLine only lets the stale-blocked lint NAME a folded archive that lacks the key.
// Two shapes: the uppercase FOLDED token in any phrasing (`🗄️ FOLDED into plan N`, the spec-sweep
// runbook's `✅ FOLDED, not built`), or `folded in`/`folded into` in any case. The bare lowercase
// word is not enough (`its folded-in tasks were never run` names no fold).
const FOLD_TOKEN_RX = /^\*\*Status:\*\*[^\n]*\bFOLDED\b/m;
const FOLD_PHRASE_RX = /^\*\*Status:\*\*[^\n]*\bfolded\s+in(?:to)?\b/im;

/** True iff the body's Status line says the plan was folded into another one (prose only). */
export function hasFoldStatusLine(content) {
  const text = String(content || '');
  return FOLD_TOKEN_RX.test(text) || FOLD_PHRASE_RX.test(text);
}

const ARCHIVE_REL_RX = /(?:^|\/)plans\/archive\//;

/**
 * plan 6442: a lazy, memoized walker over `foldedInto` chains: `walk(id)` is queue-drain's
 * resolveFoldChain over this corpus — `{ shipped, chain, stop }` (stop: 'shipped', 'no-fold',
 * 'cycle', 'unreadable', 'malformed' or 'not-archived'). A link's own shipped test is
 * isShippedArchiveContent (plan 4502's delivery fact included); a link that names a fold is
 * judged by the fold, never by its own stamp. Each plan's content is read at most once.
 * @param {Map<string,string>} relById  plan id -> tracked relative path
 * @param {(rel:string)=>string} readFile
 */
export function makeFoldChainWalker(relById, readFile) {
  const links = new Map();
  const linkOf = (id) => {
    if (!links.has(id)) {
      const rel = relById.get(id);
      let content = null;
      if (rel) {
        try {
          content = readFile(rel);
        } catch {
          content = null; // race with a concurrent move, or unreadable — stay conservative
        }
      }
      let link = null;
      if (typeof content === 'string') {
        const { id: fold, malformed } = readFoldTarget(content);
        link = {
          archived: ARCHIVE_REL_RX.test(rel),
          shipped: isShippedArchiveContent(content),
          fold,
          malformed,
        };
      }
      links.set(id, link);
    }
    return links.get(id);
  };
  const memo = new Map();
  return function walk(id) {
    if (!memo.has(id)) memo.set(id, resolveFoldChain(id, linkOf));
    return memo.get(id);
  };
}

/**
 * Build a lazy, memoized isShipped(id) predicate for classifyBlocked from a
 * plan-id→relative-path map and a content reader — an archived file's content
 * is read AT MOST ONCE, and only for ids actually looked up (classifyBlocked
 * only calls isShipped for ids whose statusOf(id) === 'archive'). Shared by
 * done-worktree.mjs's promoteWaitingBlocked and lint-stale-blocked.mjs so
 * neither hand-rolls its own read+cache for the same shipped-content check.
 * plan 6442: an archive carrying `foldedInto: N` is judged by its fold chain, not its own stamp:
 * shipped exactly when the chain ends at an archive that passes isShippedArchiveContent
 * (makeFoldChainWalker; a cycle, a malformed key, an unreadable link or a target not yet archived
 * answers false).
 * @param {Map<string,string>} relById  plan id -> tracked relative path
 * @param {(rel:string)=>string} readFile  reads a rel path to its raw content
 * @param {{ walkFold?: Function }} [opts] a shared walker, so a caller that also needs the chain
 *   reads each archive once
 * @returns {(id:string)=>boolean}
 */
export function makeArchiveIsShipped(relById, readFile, { walkFold } = {}) {
  const walk = walkFold ?? makeFoldChainWalker(relById, readFile);
  const cache = new Map();
  return function isShipped(id) {
    if (!cache.has(id)) cache.set(id, walk(id).shipped);
    return cache.get(id);
  };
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
 * @param {(id:string)=>boolean} [isReleased] true when a landed heartbeat tick clears this
 *   blocker for this waiter; defaults to false.
 * @returns {{kind:'none'|'blocked'|'promotable'|'review', ids:string[], openIds:string[], gate:boolean}}
 *   none       — no plan-id blockers (e.g. a pure trip/calendar gate); not our concern
 *   blocked    — ≥1 named blocker still open (not archived, or archived-not-shipped)
 *   promotable — every named blocker shipped or released AND no non-plan gate → safe to auto-mv
 *   review     — every named blocker shipped or released BUT a non-plan gate remains → surface, don't move
 */
export function classifyBlocked(
  content,
  statusOf,
  selfId = null,
  isShipped = () => false,
  isReleased = () => false,
) {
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
  const openIds = ids.filter(
    (id) => !((statusOf(id) === 'archive' && isShipped(id)) || isReleased(id)),
  );
  const gate = gateFromText(textFromLines(lines));
  if (openIds.length > 0) return { kind: 'blocked', ids, openIds, gate };
  return { kind: gate ? 'review' : 'promotable', ids, openIds: [], gate };
}

// ── The blockedBy / blockedReason FRONTMATTER MIRROR (plan 4324) ─────────────────────────────
//
// A plan resting in waiting-blocked/ shows what it waits on in its frontmatter (the Obsidian /
// VS Code "Properties" block), so the operator need not scroll to the body's `**Blocked-by:**`
// line. The body line stays the ONE source of truth (the ~30 readers above key on it); these
// three keys are a GENERATED MIRROR of it, the same pattern as stamp-plan-seedwrite.mjs's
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
//   blockedSince: UTC date when the emitted blocker set last changed; legacy waits are not backfilled.
//
// "Live" = a declaration line (blockedByLines: frontmatter and close-out tails already scoped
// out) with text left after its `~~struck~~` spans are removed that does not self-declare
// cleared (`none` / `resolved` / `cleared` leading token — CLEARED_DECLARATION_RX below).
//
// All three keys are REMOVED from a plan outside waiting-blocked/ (any other status folder) and from
// a waiting-blocked/ plan with no live Blocked-by line. Every writer that moves a plan into or
// out of waiting-blocked/, or rewrites its Blocked-by line, calls `syncBlockedByMirror` below —
// none re-derives the mirror — and `scripts/stamp-blocked-by.mjs --check` is the corpus-wide
// drift backstop (it is also what catches a BLOCKER being renamed, which changes the basename a
// dependent's wikilink must carry; see that script's header for why a rename is not chased from
// the rename paths themselves).
//
// Plan-id extraction is the SAME reader the drain uses (`blockerIdsOfLine`, scripts/coord/blocker-ids.mjs,
// plan 6923): a number counts only after `plan`/`plans`/`#`, as a plan basename, first on the line, or
// chained to one of those; the `unblock:` tail, quarter dates and quantities are skipped (plan 6765).
// It runs with an accept-all grounding predicate, so a named id that matches no plan file is
// surfaced as unresolved instead of silently vanishing from the mirror.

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
export const BLOCKED_SINCE_KEY = 'blockedSince';

/** Read a valid UTC calendar date for the start of this blocker set, or null. */
export function readBlockedSince(content) {
  const value = readFrontmatterKey(content, BLOCKED_SINCE_KEY);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
    ? value
    : null;
}

const utcToday = (now = new Date()) => now.toISOString().slice(0, 10);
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
 * @param {string} [opts.today] YYYY-MM-DD; defaults to the real UTC date only when a new wait starts
 * @returns {{content:string, changed:boolean, mirror:ReturnType<typeof computeBlockedByMirror>}}
 */
export function syncBlockedByMirror(
  content,
  { folder, basename = null, selfId = null, planRels = [], today } = {},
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
    let previous = null;
    try {
      previous = JSON.parse(readFrontmatterKey(src, BLOCKED_BY_KEY));
    } catch {
      /* absent or malformed mirror is a new blocker set */
    }
    const previousSet = Array.isArray(previous) ? new Set(previous) : null;
    const nextSet = new Set(mirror.blockedBy);
    const changedSet =
      !previousSet ||
      previousSet.size !== nextSet.size ||
      [...nextSet].some((value) => !previousSet.has(value));
    // gpt-review 2b6208: upsert replaces only the FIRST `key:` line, so a hand-duplicated key
    // would keep a stale second copy (and a drift check comparing only the first would call it
    // clean). Collapse each key to ONE line first — removing the earlier copies, keeping the last
    // one's position — then upsert rewrites that line in place.
    for (const key of [BLOCKED_BY_KEY, BLOCKED_REASON_KEY, BLOCKED_SINCE_KEY]) {
      while (frontmatterKeyCount(out, key) > 1) out = removeFrontmatterKey(out, key);
    }
    if (changedSet) out = upsertFrontmatterKey(out, BLOCKED_SINCE_KEY, today ?? utcToday());
    out = upsertFrontmatterKey(out, BLOCKED_BY_KEY, yamlStringList(mirror.blockedBy));
    out = upsertFrontmatterKey(out, BLOCKED_REASON_KEY, JSON.stringify(mirror.blockedReason));
  } else {
    for (const key of [BLOCKED_BY_KEY, BLOCKED_REASON_KEY, BLOCKED_SINCE_KEY]) {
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

/** Remove all three mirror keys — the move-OUT-of-waiting-blocked/ shorthand for a writer that knows
 * its destination is not waiting-blocked/ (done-worktree's close-out promoter). Equivalent to
 * `syncBlockedByMirror(content, { folder: <any other folder> }).content`. */
export function stripBlockedByMirror(content) {
  return syncBlockedByMirror(content, { folder: '' }).content;
}

/**
 * Plan 6765: the PRINT-ONLY writer note for a `waiting-blocked/` plan. Returns the lines a writer
 * (move-plan, edit-plan, the combined stamp move) prints to stderr: the waits the land step reads
 * from the plan's Blocked-by line, each with its lane, plus a NOTE for a blocker that rests in
 * `drafts`, `waiting-date`, `waiting-trip` or `parked` (it reaches a land only when that lane lets it go) and
 * for a `waiting-blocked` blocker whose own line names THIS plan back. The set is exactly the one
 * the mirror emits (`idsFromLines` over `liveBlockedByLines`, grounded by the plan files, minus the
 * plan's own id). Never refuses, never throws: every error is caught and the lines built so far
 * are returned.
 * @param {string} content the plan's raw content (the post-write text)
 * @param {object} opts
 * @param {string} opts.tool      label printed in front of each line (`move-plan`, …)
 * @param {string} opts.basename  the plan's file basename (its id is `claimedIdOfBasename`)
 * @param {string[]|(()=>string[])} opts.planRels tracked plan paths (array or thunk)
 * @param {(rel:string)=>string|null} opts.statusOf  a plan path's lane folder
 * @param {(rel:string)=>string} [opts.read] reads a plan's content (for the waits-back check)
 * @returns {string[]}
 */
export function blockerSetNotes(content, { tool, basename, planRels, statusOf, read } = {}) {
  const lines = [];
  try {
    const rels = typeof planRels === 'function' ? planRels() : planRels || [];
    const resolver = makePlanBasenameResolver(rels);
    const file = String(basename ?? '')
      .split('/')
      .pop();
    const selfId = claimedIdOfBasename(file);
    const ids = idsFromLines(liveBlockedByLines(content), resolver.has, selfId);
    if (ids.length === 0) return lines;
    const relsOfId = new Map();
    for (const rel of rels) {
      const id = claimedIdOfBasename(String(rel).trim().split('/').pop());
      if (!id) continue;
      if (!relsOfId.has(id)) relsOfId.set(id, []);
      relsOfId.get(id).push(rel);
    }
    const found = ids.map((id) => {
      const hits = relsOfId.get(id) || [];
      return {
        id,
        rel: hits.length === 1 ? hits[0] : null,
        lane: hits.length === 1 ? statusOf(hits[0]) || '?' : '?',
      };
    });
    lines.push(
      `${tool}: ${file} waits on ${found.map((f) => `${f.id} (${f.lane})`).join(', ')}; these are the ids the land step reads from its Blocked-by line.`,
    );
    for (const f of found) {
      if (
        f.lane === 'drafts' ||
        f.lane === 'waiting-date' ||
        f.lane === 'waiting-trip' ||
        f.lane === 'parked'
      ) {
        lines.push(
          `${tool}: NOTE: blocker ${f.id} rests in ${f.lane}/, so it reaches a land only when that lane lets it go. If ${f.id} is named only for context, take it out of the Blocked-by line.`,
        );
      }
    }
    if (read && selfId) {
      for (const f of found) {
        if (f.lane !== 'waiting-blocked' || !f.rel) continue;
        const back = idsFromLines(liveBlockedByLines(read(f.rel)), resolver.has, f.id);
        if (back.includes(selfId)) {
          lines.push(
            `${tool}: NOTE: blocker ${f.id} waits on this plan too, so no land can release either one. Take the context mention out of one of the two lines.`,
          );
        }
      }
    }
  } catch {
    /* print-only: a failure here never fails the write */
  }
  return lines;
}
