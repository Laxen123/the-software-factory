// scripts/coord/plan-cost-banner.mjs — the SINGLE authority for "does a plan carry a
// parseable 💰 Cost forecast banner?" (plan 1260).
//
// WHY one helper: the pre-push lint (lint-plan-cost-forecast.mjs) hard-blocks EVERY
// session's next push repo-wide until every ready/ plan carries a parseable banner —
// but the *movers* that put a plan INTO ready/ (move-plan.mjs → ready/, next-plan-id.mjs
// claim --ready) did NOT check the banner at promotion time. So a promotion of a
// pre-banner-era plan passed the mover, then blocked unrelated pushes for ALL sessions
// until a third party hand-fixed it (bit 3× on 2026-07-01/02: plans 1222, 286, 1228 —
// each promoted, each blocking, the next pusher not the promoter paying). The structural
// fix is to validate at promotion time with the EXACT predicate the lint uses — so the
// mover and the lint can never disagree about what counts as a valid banner. This module
// is that predicate + the shared help text; the lint AND the movers all call it.
//
// The parse itself is the cost parser below (it moved here from queue-drain.mjs, plan 5730,
// so this module imports nothing from the drain) — the exact signal the autonomous drain pauses on — so "banner OK here" means EXACTLY "the drain
// won't pause this plan for cost.unknown" and "the lint won't block a push over it."

import {
  frontmatterEnd,
  hasFrontmatterKey,
  readFrontmatterScalar,
  removeFrontmatterKey,
  stripFrontmatter,
  upsertFrontmatterKey,
} from './build-index-lib.mjs';
import { isAiKeyOf } from './claude-env.mjs';
import { isCalendarDate } from './exec-model-default-lib.mjs';

// --- pure: cost forecast ------------------------------------------------------

// The real banner is always a `💰`-marked line, but its formatting varies
// widely across the corpus: "> 💰 **Cost forecast:** …", "**💰 Cost
// forecast:**" (no blockquote), "> **💰 Cost forecast:**" (emoji inside the
// bold run), a bracketed qualifier like "(FIRMED)", OR — common, ~8+ archived
// plans — no bold markup at all ("> 💰 Cost forecast: ~$0 — …",
// "💰 Cost forecast: ~1 short session."). Round 2 of this plan's review
// tightened the anchor to require a `**` bold-open alongside 💰, reasoning
// that plain prose could otherwise combine "cost forecast" with an unrelated
// 💰 on one line; round 3 caught that this BROKE every real non-bold banner
// (they'd fall through to the unguarded loose fallback, reopening exactly the
// shadowing bug this plan exists to close, for the more common shape). A
// corpus check settled it: comparing this 💰-shares-a-line anchor against the
// bold-required one across all 2339 plan files under docs/superpowers/plans/
// found ZERO behavioral differences — the round-2 "adversarial prose" case
// and the round-3 "non-bold regression" case are BOTH synthetic, but the
// bold requirement's failure mode sits on a real, currently-used banner
// style while the loose anchor's failure mode requires a coincidence
// (💰 emoji + the literal phrase "cost forecast" in ordinary prose) nothing
// in the corpus does today. Anchoring on 💰-shares-a-line, unqualified, is
// the corpus-validated choice. The trailing peel (`[:*\s]*` then
// capture-to-end-of-line) is unchanged from the pre-2360 loose match, so
// every banner shape's VALUE — including one written inside a bold run, e.g.
// "**Cost forecast: ~$0**" — still resolves correctly regardless of where
// bold formatting (if any) falls.
// Shared trailing peel — "Cost forecast", any run of `:`/`*`/whitespace (the
// label's own punctuation), then everything to end-of-line is the value. Used
// by BOTH the anchored primary match and the loose fallback below so the two
// can never silently diverge on how a value is extracted once a banner LINE
// is found (only how that line is found differs between them).
const COST_LABEL_TAIL_SRC = 'Cost forecast[:*\\s]*\\s*(.+?)\\s*$';
const ANCHORED_COST_BANNER_RX = new RegExp(`^.*💰.*${COST_LABEL_TAIL_SRC}`, 'imu');
const LOOSE_COST_BANNER_RX = new RegExp(COST_LABEL_TAIL_SRC, 'im');

// One amount: `12`, `0.40`, `1,875`. A comma counts only in front of three digits.
const AMOUNT_SRC = String.raw`(?:[1-9]\d{0,2}(?:,\d{3})+(?!\d)|\d+)(?:\.\d+)?`;
// A dollar amount or range: `$3`, `$6–18`, `$8–$10`, `$25 to 35`.
const RANGE_END_SRC = String.raw`(?:\s*(?:[–—-]|to\b)\s*\$?\s*(${AMOUNT_SRC}))?`;
const DOLLAR_SRC = String.raw`\$\s*(${AMOUNT_SRC})${RANGE_END_SRC}`;
const DOLLAR_RX = new RegExp(DOLLAR_SRC, 'g');
// The `$` is optional in a ceiling figure: `> $5`, `≥ 15`.
const CEIL_RX = new RegExp(String.raw`[>≥]\s*\$?\s*(${AMOUNT_SRC})`, 'g');
const LEADING_FORECAST_RX = new RegExp(
  String.raw`^claude(?:\/\w+)?\s*:?\s*(?:about\s+)?[~≈]?\s*(?:[>≥]\s*)?${DOLLAR_SRC}`,
  'i',
);
const CLOSED_FORECAST_RX = /^(?:\s+at\s+(?:\w+\s+){1,2}prices)?\s*(?:[,·]|$)/i;

const toUsd = (digits) => Number(digits.replaceAll(',', ''));

// The largest dollar or ceiling figure in `text` as { usd, over }, or null when it has none.
// `over`: that figure came from a ceiling match.
function extractDominantFigure(text) {
  const figures = [];
  for (const [, low, high] of text.matchAll(DOLLAR_RX)) {
    figures.push({ usd: toUsd(low), over: false });
    if (high != null) figures.push({ usd: toUsd(high), over: false });
  }
  for (const [, bound] of text.matchAll(CEIL_RX)) figures.push({ usd: toUsd(bound), over: true });
  if (figures.length === 0) return null;
  const usd = Math.max(...figures.map((f) => f.usd));
  return { usd, over: figures.some((f) => f.usd === usd && f.over) };
}

// The forecast that opens a Claude slice (its high end), or null when the words after it do not
// close it. Closed: a full stop, a colon, a closed bracket, a comma or the end follows, with
// or without "at … prices" between, and the same clause names no second amount outside brackets.
// Every other wording ("for the build", "per item", ", plus $3 per item") prices a part of the
// work, so the caller falls back to the largest figure: too high is the safe side (plan 340).
function leadingForecast(claudePart) {
  const lead = claudePart.match(LEADING_FORECAST_RX);
  if (!lead) return null;
  let clause = claudePart.slice(lead[0].length);
  for (let before = null; before !== clause; ) {
    before = clause;
    clause = clause.replace(/\([^()]*\)|\[[^[\]]*\]/g, '');
  }
  [clause] = clause.split(/[.:](?=\s|$)/);
  if (clause.includes('$') || !CLOSED_FORECAST_RX.test(clause)) return null;
  return extractDominantFigure(lead[0]);
}

// Parse the text following a "Cost forecast:" line into a spend signal the
// driver can branch on. Returns { raw, usd, over, unknown, split, claude }:
//   usd      — the gated figure. On a legacy (unsplit) banner, the MAX of
//              every dollar/ceiling figure in the text (0 when the plan
//              declares no LLM spend) — max-of-figures, NOT first-figure:
//              this parser feeds pause-gates (drain `shouldPauseForCost`, $5;
//              `lint-plan-cost-forecast`), and UNDER-reporting is the dangerous
//              direction — a plan whose true spend is >$5 but parses low would
//              skip the pause and (Phase 3) auto-land, spending unforecast money.
//              So we take the worst-case figure: a leading "render $0" can't
//              mask a later "$6–18", and a "$8–$10" range resolves to its high
//              end (10). On a SPLIT banner (plan 3748), `usd` is narrowed to
//              the max figure inside the **Cash** part only — a prose-tail or
//              Claude-axis figure can no longer trip the gate.
//   over     — the dominant (max-valued) Cash-axis figure was a ceiling
//              ("> $5" / "≥ $5")
//   unknown  — no Cash-axis figure at all and no "no LLM" phrase (TBD /
//              prose-only / absent), OR a malformed split (see `split` below)
//   split    — true iff the banner used the `Cash … · Claude …` grammar
//   claude   — `{ usd, over }` for the Claude axis on a split banner: the closed
//              forecast right after the label, else the largest figure in the
//              Claude part. It never pauses the drain; `promotionSpendHold`
//              reads it (plan 4534). `null` on an unsplit banner
export function parseCost(text) {
  if (text == null) {
    return { raw: null, usd: null, over: false, unknown: true, split: false, claude: null };
  }
  const raw = String(text).trim();
  const lower = raw.toLowerCase();

  // Split-grammar detection: case-insensitive `Cash` and `Claude` LABELS —
  // anchored to where the grammar actually allows them (line-start for Cash;
  // line-start or right after the ' · ' separator for Claude), not a bare
  // \bclaude\b anywhere on the line. A loose anywhere-on-the-line match would
  // misfire on ordinary legacy prose that mentions a "claude -p" fan-out
  // (extremely common in this corpus — e.g. "$0 setup, then ~$12 of claude
  // -p"), which carries no "Cash" label at all and must keep parsing via the
  // legacy max-of-figures path below, not fall into the split/malformed branch.
  const CASH_LABEL_RX = /^cash\b/i;
  const CLAUDE_LABEL_RX = /^claude\b/i;
  // A LONE label (the other axis absent) counts as a half-written split ONLY
  // when the part is NOTHING BUT that label and its figure — `Claude ~$4`,
  // `Cash $0`, `Cash > 5`. Ordinary legacy prose that merely OPENS with the
  // word (`Claude -p fan-out … ~$12`, `Cash outlay ~$3 for Places`,
  // `Claude $85 fan-out; no cash cost`) keeps parsing on the legacy path.
  // Anchoring on "the whole part is label+figure" is what separates the two:
  // a genuine half-written split has nothing after the figure, while prose
  // always continues. Getting this wrong is repo-wide in the dangerous
  // direction — an unparseable banner both pauses the drain and makes
  // lint-plan-cost-forecast block every session's next push. Only the lone
  // case consults this: once BOTH labels are present the ` · ` grammar is
  // unambiguous, and a label there with no figure is malformed by design.
  const LONE_LABEL_FIGURE_RX = new RegExp(
    String.raw`^[a-z]+\s*(?:[~>≥]\s*)?\$?\s*${AMOUNT_SRC}${RANGE_END_SRC}\s*$`,
    'i',
  );
  const hasCash = CASH_LABEL_RX.test(raw);
  let claudeIdx = -1;
  if (CLAUDE_LABEL_RX.test(raw)) {
    claudeIdx = 0; // a Claude-only malformed split ("Claude ~$4", no Cash at all)
  } else {
    const dotMatch = raw.match(/·\s*/);
    if (dotMatch) {
      const afterDot = dotMatch.index + dotMatch[0].length;
      if (CLAUDE_LABEL_RX.test(raw.slice(afterDot))) claudeIdx = afterDot;
    }
  }
  const hasClaude = claudeIdx !== -1;

  if (hasCash && hasClaude) {
    // Slice BEFORE extracting figures — a prose tail (e.g. "… at $0.025/call")
    // must never leak into either axis's max. Cash runs from its label (line
    // start) to the ' · ' separator (or the Claude label, if the separator is
    // missing); Claude runs from its label to the ' — ' prose break (or end
    // of line).
    const cashIdx = 0;
    const dotIdx = raw.indexOf(' · ');
    const cashEnd = dotIdx !== -1 && dotIdx < claudeIdx ? dotIdx : claudeIdx;
    const cashPart = raw.slice(cashIdx, cashEnd);
    const dashIdx = raw.indexOf(' — ', claudeIdx);
    const claudePart = dashIdx !== -1 ? raw.slice(claudeIdx, dashIdx) : raw.slice(claudeIdx);

    const cashFigure = extractDominantFigure(cashPart);
    // plan 4534: subscription/no-spend prose supplies zero only on the Claude axis.
    const claudeFigure =
      leadingForecast(claudePart) ??
      extractDominantFigure(claudePart) ??
      (/^claude(?:\/model)?\b\s*:?\s*(?:not billed|subscription|no (?:claude|llm|model) spend)\b/i.test(
        claudePart,
      ) && !/\b(?:TBD|unknown|unsure|estimate)\b|\?/i.test(claudePart)
        ? { usd: 0, over: false }
        : null);

    // A half-written split (either axis present with no figure after it) is
    // malformed, not a silent fall-back to a legacy max-of-figures read —
    // otherwise an author writing "Cash $0 · Claude" with no number could
    // have the gate pick up a stray figure from the prose tail.
    if (cashFigure == null || claudeFigure == null) {
      return { raw, usd: null, over: false, unknown: true, split: true, claude: null };
    }
    return {
      raw,
      usd: cashFigure.usd,
      over: cashFigure.over,
      unknown: false,
      split: true,
      claude: { usd: claudeFigure.usd, over: claudeFigure.over },
    };
  }

  if (hasCash !== hasClaude) {
    // Exactly one label present. It is a half-written split ONLY if a figure
    // follows the label directly (`Claude ~$4`, `Cash $0`); otherwise the word
    // is just the opening of legacy prose (`Claude -p fan-out …`, `Cash outlay
    // ~$3 …`) and falls through to the legacy path below, unchanged.
    const loneLabelPart = hasCash ? raw : raw.slice(claudeIdx);
    if (LONE_LABEL_FIGURE_RX.test(loneLabelPart)) {
      return { raw, usd: null, over: false, unknown: true, split: true, claude: null };
    }
  }

  // Neither label present: today's legacy single-figure grammar, byte-identical.
  const figure = extractDominantFigure(raw);
  if (figure != null) {
    return { raw, usd: figure.usd, over: figure.over, unknown: false, split: false, claude: null };
  }

  // No figure: "no LLM spend" is an explicit prose zero; anything else is unknown.
  if (/\bno\s+llm\b/.test(lower)) {
    return { raw, usd: 0, over: false, unknown: false, split: false, claude: null };
  }
  return { raw, usd: null, over: false, unknown: true, split: false, claude: null };
}

// The Cost forecast value of an already frontmatter-stripped body: the 💰-anchored banner line,
// else the loose phrase match; `parseCost(null)` (unknown) when neither exists.
export function costFromBody(body) {
  const costM = body.match(ANCHORED_COST_BANNER_RX) || body.match(LOOSE_COST_BANNER_RX);
  return parseCost(costM ? costM[1] : null);
}

// The parsed Cost forecast (`{ usd, over, unknown, split, claude, raw }`) — the one reader the
// banner gate, the spend hold and the plan record share (plan 5728).
export function readCostForecast(basename, content) {
  return costFromBody(stripFrontmatter(content));
}

// The example banners shown in every "missing/unparseable banner" rejection, so the
// fixer sees the shape in the same message that rejected them. ONE copy — reused by the
// lint and by both movers, so the guidance can never drift between them.
//
// plan 3748: the first three lines are the split `Cash … · Claude …` grammar
// — Cash is real money out (Google Places/Geocoding, Nimble, Apify, …) and
// gates the drain; Claude is model spend and is informational only. The
// fourth line keeps the ORIGINAL legacy single-figure form (unsplit,
// still-valid) so the reader sees both grammars accepted side by side.
export const COST_BANNER_EXAMPLES = [
  '> 💰 **Cost forecast:** Cash $0 · Claude $0 — frontend-only; no spend of either kind.',
  '> 💰 **Cost forecast:** Cash ~$2 · Claude ~$1 — Google Geocoding (low-hundreds reqs).',
  '> 💰 **Cost forecast:** Cash $0 · Claude ~$85 — a claude -p fan-out; no money leaves an account.',
  '> 💰 **Cost forecast:** ~$85 — needs a claude -p fan-out; operator-scoped.',
];

// true iff `content` (a plan body) carries a parseable Cost forecast banner. `basename`
// is the plan's file basename (e.g. "1260-Infra-….md"); it only feeds parseDrainMeta's
// id/slug fields, not the cost parse (cost is content-only), so a placeholder is fine
// when the id is not yet assigned (the next-plan-id mint path).
export function hasParseableCostBanner(basename, content) {
  return !readCostForecast(basename, content).unknown;
}

// The shared ready/-banner GATE used by BOTH movers (move-plan → ready/, next-plan-id
// --ready), so the gate — not just the predicate — is one authority (plan 1260; the
// plan-1240 "never two diverging copies of one predicate" rule applied to the wrapper too).
// Returns the assembled rejection message when `content` lacks a parseable banner, or null
// when it's OK. `intro` is the caller-specific first sentence; the shared help block is
// always appended. The caller throws with ITS OWN error type — the only thing that
// legitimately differs between the two sites (move-plan: a fatal exit-2 usage error;
// next-plan-id: a plain exit-1 Error).
export function readyCostBannerError(basename, content, intro) {
  if (hasParseableCostBanner(basename, content)) return null;
  return `${intro}\n${costBannerHelp()}`;
}

// The actionable help block appended to both the lint's and the movers' rejection —
// the example banners + where to read more. Returned as a string (already indented) so
// each caller can prepend its own one-line header.
export function costBannerHelp() {
  return [
    '  Add a banner the autonomous drain can read (just below the SEED-WRITE banner):',
    ...COST_BANNER_EXAMPLES.map((e) => `    ${e}`),
    '',
    '  Cash is the axis the drain gates on (real money out); Claude (model spend) is',
    '  informational only and never pauses the drain. Both grammars above are parseable.',
    '  Put the whole forecast right after Claude and close it with a full stop, a colon or a bracket.',
    '  If the line does not close it there, the largest figure in the Claude part counts.',
    '',
    '  Without it the drain PAUSES on this plan (cost.unknown) until it is fixed. See',
    '  docs/coord/plan-lanes.md § The two mandatory banners.',
  ].join('\n');
}

// plan 4534: one comparison for promotion holds and the drain's non-data-pass pause.
export function figureOverCeiling({ usd, over }, ceilingUsd) {
  return usd != null && (usd > ceilingUsd || (!!over && usd >= ceilingUsd));
}

const SPEND_YES_KEYS = { cash: 'spendYesCash', claude: 'spendYesClaude' };

export function readSpendYes(content) {
  const figure = (key) => {
    const raw = readFrontmatterScalar(content, key);
    if (typeof raw !== 'string' || !/^\d+(\.\d+)?\+?$/.test(raw)) return null;
    const usd = Number.parseFloat(raw);
    return Number.isFinite(usd) ? { usd, over: raw.endsWith('+') } : null;
  };
  return {
    cash: figure(SPEND_YES_KEYS.cash),
    claude: figure(SPEND_YES_KEYS.claude),
    on: readFrontmatterScalar(content, 'spendYesOn') ?? null,
  };
}

// Plan 8838: the operator's yes for a plan's paid runs, one amount per currency for all its paid
// runs together from that day on. Its own fields, because `spendYes*` answers another question (may
// this plan be released?) and is also written by a move out of the operator's lane. Only
// stamp-spend-yes.mjs writes these.
const PAID_RUN_YES = { usd: 'paidRunYesUsd', sek: 'paidRunYesSek', on: 'paidRunYesOn' };
export const PAID_RUN_YES_KEYS = Object.freeze(Object.values(PAID_RUN_YES));

/**
 * A plain decimal amount above zero, else null: no sign, no exponent, no unit, no thousands mark, and
 * at most two decimals, because a cent and an öre are the smallest amounts there are.
 */
export function readPlainAmount(raw) {
  if (typeof raw !== 'string' || !/^\d+(\.\d{1,2})?$/.test(raw)) return null;
  const amount = Number(raw);
  return Number.isFinite(amount) && amount > 0 ? amount : null;
}

/** `{ usd, sek, on }`; a currency with no valid amount is null, and without a valid day all are. */
export function readPaidRunYes(content) {
  const on = readFrontmatterScalar(content, PAID_RUN_YES.on);
  if (!isCalendarDate(on)) return { usd: null, sek: null, on: null };
  const amount = (key) => readPlainAmount(readFrontmatterScalar(content, key));
  return { usd: amount(PAID_RUN_YES.usd), sek: amount(PAID_RUN_YES.sek), on };
}

/** The plan with this yes and no other: a new yes replaces the old one whole. */
export function withPaidRunYes(content, { usd, sek, on }) {
  for (const key of PAID_RUN_YES_KEYS)
    while (hasFrontmatterKey(content, key)) content = removeFrontmatterKey(content, key);
  for (const [name, value] of Object.entries({ usd, sek, on }))
    if (value !== undefined) content = upsertFrontmatterKey(content, PAID_RUN_YES[name], value);
  return content;
}

// Plan 8995: the operator's yes for a paid AI key. A separate question from both yeses above: an amount
// never allows a key, and a key never raises an amount. Only stamp-spend-yes.mjs writes these, and
// paid-ai-key.mjs decides with them. The lines are read strictly: a duplicate, an unknown field, a
// comment or another spelling makes the whole approval unreadable, and unreadable means no.
const PAID_AI_KEY_YES = {
  id: 'paidAiKeyYesId',
  on: 'paidAiKeyYesOn',
  names: 'paidAiKeyYesNames',
  tool: 'paidAiKeyYesTool',
  source: 'paidAiKeyYesSource',
  run: 'paidAiKeyYesRun',
  until: 'paidAiKeyYesUntil',
};
export const PAID_AI_KEY_YES_KEYS = Object.freeze(Object.values(PAID_AI_KEY_YES));
export const PAID_AI_KEY_SCOPE_RX = /^args:[0-9a-f]{32}$/;
const PAID_AI_KEY_LINE_RX = /^\s*["']?paidAiKeyYes/i;
const PAID_AI_KEY_FORM_RX = /^(paidAiKeyYes[A-Z][a-z]+): "([^"\\]*)"$/;
const UTC_SECOND_RX = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;
const UNTIL_RX = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ)\[([A-Za-z0-9_+/-]+)\]$/;

const isUtcSecond = (text) =>
  UTC_SECOND_RX.test(text) &&
  !Number.isNaN(Date.parse(text)) &&
  new Date(text).toISOString() === text.replace('Z', '.000Z');

/** `vendor:ENV_NAME,…` as a sorted list, or null when any part is malformed, unknown or repeated. */
export function parsePaidAiKeyNames(text) {
  const names = String(text ?? '').split(/\s*,\s*/);
  const whole = names.every((name) => {
    const [vendor, envName, ...rest] = name.split(':');
    return rest.length === 0 && isAiKeyOf(vendor, envName ?? '');
  });
  return whole && new Set(names).size === names.length ? names.sort() : null;
}

/** A tool as its path in the repository, and its subcommand when it has one. */
export function isPaidAiKeyTool(tool) {
  return (
    typeof tool === 'string' &&
    /^[A-Za-z0-9_][A-Za-z0-9_.-]*(\/[A-Za-z0-9_][A-Za-z0-9_.-]*)+\.(mjs|ts|py)( [a-z][a-z0-9-]*)?$/.test(
      tool,
    )
  );
}

const paidAiKeyLineNumbers = (lines) => {
  const end = frontmatterEnd(lines);
  return end === -1
    ? []
    : lines.flatMap((line, i) => (i > 0 && i < end && PAID_AI_KEY_LINE_RX.test(line) ? [i] : []));
};

/** Every frontmatter line of the approval as written, so a writer can refuse any change to them. */
export function paidAiKeyLines(content) {
  const lines = String(content ?? '').split(/\r?\n/);
  return paidAiKeyLineNumbers(lines)
    .map((i) => lines[i])
    .join('\n');
}

/**
 * `{ grant, problem }`: no approval gives both null, one that cannot be read gives the problem.
 * `grant` is `{ id, on, names, tool, source, run, until }`, with `until` as `{ text, utc, zone }`, and
 * exactly one of `run` and `until` set.
 */
export function readPaidAiKeyYes(content) {
  const text = paidAiKeyLines(content);
  if (!text) return { grant: null, problem: null };
  const bad = (problem) => ({ grant: null, problem });
  const found = {};
  for (const line of text.split('\n')) {
    const [, key, value] = PAID_AI_KEY_FORM_RX.exec(line) ?? [];
    const field = Object.keys(PAID_AI_KEY_YES).find((name) => PAID_AI_KEY_YES[name] === key);
    if (!field) return bad('a line of it is malformed');
    if (field in found) return bad(`${key} is there twice`);
    found[field] = value;
  }
  for (const field of ['id', 'on', 'names', 'tool', 'source'])
    if (!found[field]) return bad(`${PAID_AI_KEY_YES[field]} is missing`);
  if (!/^[1-9]\d*-[0-9a-f]{16}$/.test(found.id)) return bad('its id is malformed');
  if (!isUtcSecond(found.on)) return bad('its time is malformed');
  const names = parsePaidAiKeyNames(found.names);
  if (!names) return bad('its key names are malformed');
  if (!isPaidAiKeyTool(found.tool)) return bad('its tool is malformed');
  if ('run' in found === 'until' in found)
    return bad('it needs one run or one end time, and not both');
  let until = null;
  if ('until' in found) {
    const [, utc, zone] = UNTIL_RX.exec(found.until) ?? [];
    if (!utc || !isUtcSecond(utc)) return bad('its end time is malformed');
    until = { text: found.until, utc, zone };
  } else if (!PAID_AI_KEY_SCOPE_RX.test(found.run)) return bad('its run is malformed');
  const { id, on, tool, source, run = null } = found;
  return { grant: { id, on, names, tool, source, run, until }, problem: null };
}

/** The plan with this approval and no other; with null, the plan without any. */
export function withPaidAiKeyYes(content, grant) {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const lines = content.split(/\r?\n/);
  for (const i of paidAiKeyLineNumbers(lines).reverse()) lines.splice(i, 1);
  const bare = lines.join(eol);
  if (!grant) return bare;
  const values = { ...grant, names: grant.names.join(', '), until: grant.until?.text };
  const added = Object.entries(PAID_AI_KEY_YES)
    .filter(([field]) => values[field] != null)
    .map(([field, key]) => `${key}: "${values[field]}"`);
  const end = frontmatterEnd(lines);
  if (end === -1) throw new Error('the plan has no frontmatter to record the approval in');
  lines.splice(end, 0, ...added);
  return lines.join(eol);
}

/**
 * A named end time as `{ text, utc, zone }`: `2026-12-28T18:00[Europe/Stockholm]` becomes the UTC
 * second it names, and the run must be before it. Throws on a missing part, an unknown zone, and a
 * local time that the zone skips or has twice, because none of those names one moment.
 */
export function parsePaidAiKeyUntil(text) {
  const [, local, zone] =
    /^(\d{4}-\d\d-\d\dT\d\d:\d\d)\[([A-Za-z0-9_+/-]+)\]$/.exec(text ?? '') ?? [];
  if (!local)
    throw new Error('write the end time as 2026-12-28T18:00[Europe/Stockholm], zone included');
  let format;
  try {
    format = new Intl.DateTimeFormat('sv-SE', {
      timeZone: zone,
      dateStyle: 'short',
      timeStyle: 'medium',
    });
  } catch {
    throw new Error(`${zone} is not a time zone`);
  }
  const wall = Date.parse(`${local}:00Z`);
  if (Number.isNaN(wall) || new Date(wall).toISOString().slice(0, 16) !== local)
    throw new Error(`${local} is not a real date and time`);
  // Every zone is within a day of UTC on a quarter of an hour, so all candidates are looked at.
  const hits = [];
  for (let quarters = -96; quarters <= 96; quarters++) {
    const at = wall + quarters * 15 * 60 * 1000;
    if (format.format(at).replace(' ', 'T') === `${local}:00`) hits.push(at);
  }
  if (hits.length !== 1)
    throw new Error(`${local} in ${zone} ${hits.length ? 'happens twice' : 'does not exist'}`);
  const utc = new Date(hits[0]).toISOString().replace('.000Z', 'Z');
  return { text: `${utc}[${zone}]`, utc, zone };
}

function spendYesCovers(approved, figure) {
  return (
    approved &&
    (!figureOverCeiling(figure, approved.usd) || (approved.over && approved.usd === figure.usd))
  );
}

export function promotionSpendHold(basename, content, ceilingUsd) {
  const cost = readCostForecast(basename, content);
  if (cost.unknown) return null;
  const yes = readSpendYes(content);
  const figures = { cash: null, claude: null };
  const axes = [];
  for (const axis of Object.keys(SPEND_YES_KEYS)) {
    const figure = axis === 'cash' ? cost : cost.claude;
    if (!figure || !figureOverCeiling(figure, ceilingUsd)) continue;
    if (spendYesCovers(yes[axis], figure)) continue;
    axes.push(axis);
    figures[axis] = { usd: figure.usd, over: Boolean(figure.over) };
  }
  if (!axes.length) return null;
  return {
    cashUsd: cost.usd,
    claudeUsd: cost.claude?.usd ?? null,
    axes,
    figures,
    text: axes
      .map((axis) => {
        const figure = figures[axis];
        return `${axis === 'cash' ? 'Cash' : 'Claude'} ${figure.over ? '> ' : ''}$${figure.usd}`;
      })
      .join(', '),
  };
}

export function readParkedSpendFigures(text) {
  const figures = {};
  for (const [, axis, segment] of text.matchAll(
    /\b(Cash|Claude)\b((?:(?!\b(?:Cash|Claude)\b)(?:[^,;·)\n]|,(?=\d{3}(?!\d))))*)/g,
  )) {
    const figure = extractDominantFigure(segment);
    if (figure) figures[axis.toLowerCase()] ??= figure;
  }
  return figures;
}

export function withSpendYes(content, { ceilingUsd, on, approved }) {
  const hold = promotionSpendHold('', content, ceilingUsd);
  const stamped = [];
  const skipped = [];
  if (!hold) return { content, stamped, skipped };
  const yes = approved === undefined ? null : readSpendYes(content);
  for (const axis of hold.axes) {
    const figure = approved === undefined ? hold.figures[axis] : approved[axis];
    if (!figure) {
      skipped.push(axis);
      continue;
    }
    if (!figureOverCeiling(figure, ceilingUsd) || spendYesCovers(yes?.[axis], figure)) continue;
    const { usd, over } = figure;
    content = upsertFrontmatterKey(content, SPEND_YES_KEYS[axis], `${usd}${over ? '+' : ''}`);
    stamped.push(axis);
  }
  if (stamped.length) content = upsertFrontmatterKey(content, 'spendYesOn', on);
  return { content, stamped, skipped };
}
