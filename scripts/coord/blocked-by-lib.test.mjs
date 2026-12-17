// scripts/blocked-by-lib.test.mjs — unit tests for the shared Blocked-by matcher.
// node:test, no fs/git. The corpus is injected as a plain id→folder map so the
// tests pin the parsing + classification decisions, not the filesystem.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';
import { gitRepoIsolatedEnv, scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
import '../done-worktree.mjs';
import { promoteWaitingBlocked, parseUndeliveredParkLine } from './land/close-out.mjs';
import { heartbeatReleaseFor } from './heartbeat-release.mjs';
import {
  blockedByText,
  blockedByLines,
  tailOnlyBlockedByLines,
  referencedBlockerIds,
  hasNonPlanGate,
  classifyBlocked,
  isShippedArchiveContent,
  makeArchiveIsShipped,
  makeArchiveIsUndelivered,
  makeFoldChainWalker,
  hasFoldStatusLine,
  readDeliveryFact,
  isUndeliveredArchiveContent,
  correctDeliveryFact,
  readDeliveryCorrection,
  ARCHIVE_COMPLETED_RX,
  STRIKETHROUGH_RX,
  BLOCKED_BY_LINE_RE,
  rewriteFirstBlockedByLine,
  readBlockedSince,
  syncBlockedByMirror,
  stripBlockedByMirror,
  computeBlockedByMirror,
  makePlanBasenameResolver,
  blockerSetNotes,
  blockedReasonFromText,
  BLOCKED_REASON_MAX,
  blockedByNamesPlan,
  liveBlockedByLines,
} from './blocked-by-lib.mjs';
import { readFrontmatterKey, hasFrontmatterKey } from './build-index-lib.mjs';
// plan 1836: queue-drain.mjs deliberately keeps its OWN copy of this regex rather
// than importing from blocked-by-lib.mjs (queue-drain.mjs is adopted byte-identical
// by the tandapp sibling, which does not adopt blocked-by-lib.mjs — see the comment
// on queue-drain.mjs's own ARCHIVE_COMPLETED_RX). This file (blocked-by-lib.test.mjs)
// is NOT adopted by any sibling, so it is the safe place to pin that the two literals
// never drift apart.
import {
  ARCHIVE_COMPLETED_RX as QUEUE_DRAIN_ARCHIVE_COMPLETED_RX,
  STRIKETHROUGH_RX as QUEUE_DRAIN_STRIKETHROUGH_RX,
  BLOCKED_BY_LINE_RE as QUEUE_DRAIN_BLOCKED_BY_LINE_RE,
  parseDrainMeta,
} from './queue-drain.mjs';

// id→folder corpus helper → statusOf
const corpus = (map) => (id) => map[id] ?? null;

// isShipped stub for tests exercising the pre-1836 "archive/ = cleared" shape —
// every archived id in this test's corpus is treated as shipped, isolating the
// test's intent (blocked vs. archived) from the separate shipped-vs-closed axis.
const shippedAll = () => true;

// The real plan-484 body that the broken auto-promoter missed (2026-06-13).
const PLAN_484 = `---
summary: "NO chain-template fast-path …"
---
# NO chain-template homepage/pricelistUrl fast-path

**Blocked-by:** plan 477's WS-4 chain lane (477 promoted to ready/ 2026-06-12) — revive when the chain-lane machinery lands
> **Blocked-by:** the 474 NO-import family (NO records with country:"NO" + chain locations) **and** the WS-4 chain lane (the apply machinery these URLs feed). Revive when BOTH have landed.

## What to build
…
`;

// Plan 6923: a twin of PLAN_484 whose second line cues its blocker ("plan 474"). The original
// line ("the 474 NO-import family") no longer reads 474 (an uncued number that is not first on the
// line); tests that need TWO blockers use this twin.
const PLAN_484_TWO = PLAN_484.replace('the 474 NO-import family', 'plan 474 NO-import family');

test('blockedByText captures both plain and `>`-quoted **Blocked-by:** lines, drops body prose', () => {
  const t = blockedByText(PLAN_484);
  assert.match(t, /plan 477's WS-4 chain lane/);
  assert.match(t, /the 474 NO-import family/);
  assert.ok(!/What to build/.test(t), 'must not leak non-Blocked-by prose');
});

test('blockedByText: the retired hyphenated `**Blocked-by-plan:**` token is NOT matched', () => {
  // a line using the old token must not leak its ids into the matcher (review fix)
  const body = '# x\n\n**Blocked-by-plan:** 477 must ship first\n';
  assert.equal(blockedByText(body), '');
  assert.deepEqual(
    referencedBlockerIds(body, () => true),
    [],
  );
});

test('hasNonPlanGate: "availability" in rationale prose is NOT a gate (review fix), but "operator" is', () => {
  assert.equal(
    hasNonPlanGate('**Blocked-by:** 477 (waiting on slot availability data to stabilise)'),
    false,
  );
  assert.equal(
    hasNonPlanGate('**Blocked-by:** operator availability for the manual capture'),
    true,
  );
});

test('referencedBlockerIds: the cued id ("477") is grounded; "the 474 NO-import family" is uncued text (plan 6923)', () => {
  const statusOf = corpus({ 474: 'archive', 477: 'archive' });
  assert.deepEqual(
    referencedBlockerIds(PLAN_484, (id) => statusOf(id) != null),
    ['477'],
  );
  assert.deepEqual(
    referencedBlockerIds(PLAN_484_TWO, (id) => statusOf(id) != null),
    ['474', '477'],
  );
});

test('referencedBlockerIds: a 4-digit plan id is extracted and grounded (plan 1002)', () => {
  const body = '**Blocked-by:** plan 1001 reply tail (1001-Other) — revive when it lands';
  const statusOf = corpus({ 1001: 'waiting-operator' });
  assert.deepEqual(
    referencedBlockerIds(body, (id) => statusOf(id) != null),
    ['1001'],
  );
});

test('referencedBlockerIds: a 3-digit and a 4-digit id sort numerically, not lexicographically (plan 2447)', () => {
  const body = '**Blocked-by:** plans 1055 and 641 must both land first';
  const statusOf = corpus({ 1055: 'ready', 641: 'archive' });
  assert.deepEqual(
    referencedBlockerIds(body, (id) => statusOf(id) != null),
    ['641', '1055'],
  );
});

test('referencedBlockerIds: prose-noise 3-digit tokens that are not real plans are dropped', () => {
  const body =
    '**Blocked-by:** operator green-light + cost approval (~$227 remaining = 648 records × $0.35)';
  // neither 227 nor 648 is a real plan → no phantom blockers
  assert.deepEqual(
    referencedBlockerIds(body, () => false),
    [],
  );
  // plan 2417 (design A): both numerals sit inside a parenthetical aside with no
  // `plan[s]?`/`#`/basename cue, so neither grounds even when isPlanId would allow it —
  // "~$227 remaining = 648 records" is cost-approval prose, not a blocker declaration.
  assert.deepEqual(
    referencedBlockerIds(body, (id) => id === '227' || id === '648'),
    [],
  );
});

test('referencedBlockerIds: a self-reference in the Blocked-by line is excluded', () => {
  const body =
    '**Blocked-by:** plans 432 + 436. 438 is the residual-cohort signal — run after 432 collapses dups. Revive when BOTH 432 and 436 have archived.';
  const statusOf = corpus({ 432: 'archive', 436: 'archive', 438: 'waiting-blocked' });
  // 438 (self) is not its own blocker
  assert.deepEqual(
    referencedBlockerIds(body, (id) => statusOf(id) != null, '438'),
    ['432', '436'],
  );
});

test('referencedBlockerIds: a range "478-479" yields both ids; a year "2026" yields none', () => {
  const body = '**Blocked-by:** plans 478-479 must land first (spec dated 2026-06-09)';
  const statusOf = corpus({ 478: 'ready', 479: 'ready' });
  assert.deepEqual(
    referencedBlockerIds(body, (id) => statusOf(id) != null),
    ['478', '479'],
  );
});

// ── plan 2417: Blocked-by blocker-id extraction grounds prose numerals as plan ids ──
// Design A (ruled at spec-pass, refined against the live corpus at execution time): at
// a Blocked-by declaration's TOP LEVEL every numeral grounds — the corpus routinely
// names multiple real blockers without repeating "plan" for each one ("the covering
// refreshes: 1055 ... + 1541 ...", "1551/1552/1554 ready, 1917 waiting-blocked on
// 1551, ..."), so requiring an explicit per-id cue there was found (via the Work-0
// corpus audit) to silently DROP genuine open blockers — a dangerous premature-promote
// risk, worse than the phantom-blocker bug this plan fixes. INSIDE a parenthetical
// aside a numeral only grounds when explicitly cued by `plan[s]?`/`#`/a
// `NNNN-Category-slug` basename — that is where the corpus's genuine phantoms live (a
// record-id list, a "plan-2299 precedent" citation, a bare date). Design B
// (belt-and-braces): inline-code spans and ISO dates are stripped before scanning
// regardless of position, so a cue-adjacent code span or date can never ground.

test('referencedBlockerIds: the verbatim 2403 evidence line extracts exactly [2382], not the five raw digit tokens (plan 2417)', () => {
  // All five numbers below are grounded as REAL plan ids on purpose — proves the other
  // four are excluded because they are un-cued prose (a date, three backtick-quoted
  // source-line refs), not because isPlanId happens to reject them.
  const body =
    "**Blocked-by:** RESOLVED — plan 2382 archived 2026-07-25; `fetchSessionsCovering` (cursor paging, TRUNCATED result) verified landed on master (`wake-stalls.mjs:327`), both call sites verified still on plain `fetchSessions(ws)` (`cloud-session-hygiene.mjs:282`, `:590`). Specced by the same day's later spec-sweep, see the verdict below.";
  const statusOf = corpus({
    2382: 'archive',
    2026: 'archive',
    327: 'archive',
    282: 'archive',
    590: 'archive',
  });
  assert.deepEqual(
    referencedBlockerIds(body, (id) => statusOf(id) != null),
    ['2382'],
  );
});

test('referencedBlockerIds: "plans 2201+2202+2203 (Wave A defect fixes) must land on master" extracts all three (plan 2141 multi-blocker shape)', () => {
  const body = '**Blocked-by:** plans 2201+2202+2203 (Wave A defect fixes) must land on master';
  const statusOf = corpus({ 2201: 'archive', 2202: 'in-progress', 2203: 'ready' });
  assert.deepEqual(
    referencedBlockerIds(body, (id) => statusOf(id) != null),
    ['2201', '2202', '2203'],
  );
});

test('classifyBlocked: a real cued blocker plus a backtick-quoted source-line citation → promotable (design B strips the code span before grounding)', () => {
  const body = '**Blocked-by:** plan 2199 landed; regression verified per `foo.mjs:327`.';
  // 327 is grounded as a REAL (unrelated) plan id too — proves it drops because of the
  // code-span strip, not because isPlanId happens to reject it.
  const statusOf = corpus({ 2199: 'archive', 327: 'archive' });
  const c = classifyBlocked(body, statusOf, '2417', shippedAll);
  assert.equal(c.kind, 'promotable');
  assert.deepEqual(c.ids, ['2199']);
});

test('referencedBlockerIds: 2364 opens the line and plan-2299 is a cue; 1055 and 1541 are uncued mid-sentence numbers, and a parenthetical record-id list does not count (real corpus shape, plan 2369, rule of plan 6923)', () => {
  const body =
    '**Blocked-by:** 2364 lands (fix + audit report), then the covering refreshes: 1055 (SE records 291/427/459/552/787) + 1541 (NO records 1191/1203) — national-refresh supersession (plans-workflow §, plan-2299 precedent).';
  const statusOf = corpus({
    2364: 'in-progress',
    1055: 'waiting-blocked',
    1541: 'waiting-blocked',
    291: 'archive', // grounded as a REAL (unrelated) plan id too — proves the parenthetical
    2299: 'archive', // record list and the hyphenated "plan-2299" citation drop on their own
  });
  assert.deepEqual(
    referencedBlockerIds(body, (id) => statusOf(id) != null),
    ['2299', '2364'],
  );
});

test('referencedBlockerIds: a `NNNN-Category-slug` basename cues an id even inside a parenthetical aside', () => {
  const body = '**Blocked-by:** plan 2199 (superseded by 1752-Infra-seam-guard.md — same defect)';
  const statusOf = corpus({ 2199: 'archive', 1752: 'archive' });
  assert.deepEqual(
    referencedBlockerIds(body, (id) => statusOf(id) != null),
    ['1752', '2199'],
  );
});

// ── plan 2174: strikethrough Blocked-by clearing — spec-sweeps/board-passes "clear" a
// stale blocker by striking it through (`~~2123~~ CLEARED …`) instead of erasing it.
// Struck text is semantically deleted, so it must not feed referencedBlockerIds.

test('blockedByText strips a `~~struck~~` span; blockedByLines preserves the raw line', () => {
  const body = '**Blocked-by:** ~~2123~~ CLEARED (spec-sweep) — landed. Executable now.';
  assert.equal(blockedByText(body), 'CLEARED (spec-sweep) — landed. Executable now.');
  assert.deepEqual(blockedByLines(body), [
    '~~2123~~ CLEARED (spec-sweep) — landed. Executable now.',
  ]);
});

test('referencedBlockerIds: a struck bare id ("(i)") does not extract — only the CLEARED remainder is judged', () => {
  const body = '**Blocked-by:** ~~2123~~ CLEARED (spec-sweep) — landed. Executable now.';
  const statusOf = corpus({ 2123: 'archive' });
  assert.deepEqual(
    referencedBlockerIds(body, (id) => statusOf(id) != null),
    [],
  );
});

test('classifyBlocked: a struck bare id classifies as none ("(i)")', () => {
  const body = '**Blocked-by:** ~~2123~~ CLEARED (spec-sweep) — landed. Executable now.';
  const statusOf = corpus({ 2123: 'archive' });
  const c = classifyBlocked(body, statusOf, '2142', shippedAll);
  assert.equal(c.kind, 'none');
});

test('referencedBlockerIds: a struck "plan NNNN" reference does not extract ("(ii)")', () => {
  const body = '**Blocked-by:** ~~plan 2123~~ CLEARED — superseded by the national refresh.';
  const statusOf = corpus({ 2123: 'archive' });
  assert.deepEqual(
    referencedBlockerIds(body, (id) => statusOf(id) != null),
    [],
  );
});

test('classifyBlocked: an UN-struck reference alongside a struck one still blocks ("(iii)")', () => {
  const body = '**Blocked-by:** ~~2123~~ now blocked by plan 2200';
  const statusOf = corpus({ 2123: 'archive', 2200: 'in-progress' });
  const c = classifyBlocked(body, statusOf, '2201', shippedAll);
  assert.equal(c.kind, 'blocked');
  assert.deepEqual(c.openIds, ['2200']);
});

test('hasNonPlanGate: a struck gate keyword does not fire — only an UN-struck one does', () => {
  assert.equal(
    hasNonPlanGate('**Blocked-by:** ~~operator must approve~~ CLEARED — auto-promotable now.'),
    false,
  );
  assert.equal(hasNonPlanGate('**Blocked-by:** ~~2123~~ operator must re-approve scope'), true);
});

test('classifyBlocked: sonnet-review regression — a struck plan-id blocker with a live UN-struck gate surfaces as review, not none', () => {
  // Before stripping existed, ids would have included 2123 (archived+shipped), and
  // hasNonPlanGate would have run, correctly yielding 'review'. The strip-then-
  // classify fix must not silently drop that gate to 'none' just because the ONLY
  // named plan-id happened to be the one that got struck out.
  const body = '**Blocked-by:** ~~2123~~ operator must re-approve scope';
  const statusOf = corpus({ 2123: 'archive' });
  const c = classifyBlocked(body, statusOf, null, shippedAll);
  assert.equal(c.kind, 'review');
  assert.equal(c.gate, true);
});

test('classifyBlocked: a genuinely id-less line (pure trip/calendar gate) still classifies none — unaffected by the review fix', () => {
  const body = '**Blocked-by:** cron surfaces ≥1 changed record';
  const c = classifyBlocked(body, corpus({}), null, shippedAll);
  assert.equal(c.kind, 'none');
  assert.equal(c.gate, false);
});

test('hasNonPlanGate: bare ISO date is NOT a gate; operator/calendar/trip/cron ARE', () => {
  assert.equal(hasNonPlanGate(PLAN_484), false); // "(… 2026-06-12)" bare date only
  assert.equal(hasNonPlanGate('**Blocked-by:** operator green-light to promote'), true);
  assert.equal(hasNonPlanGate('**Blocked-by:** calendar: start on/after 2026-06-14'), true);
  assert.equal(hasNonPlanGate('**Blocked-by:** trip-condition — revive if reported'), true);
  assert.equal(hasNonPlanGate('**Blocked-by:** cron surfaces ≥1 changed record'), true);
  assert.equal(hasNonPlanGate('**Blocked-by:** Run 3 due >=2026-06-15'), true);
});

test('classifyBlocked: plan 484 with both blockers archived-and-shipped and no gate → promotable', () => {
  const statusOf = corpus({ 474: 'archive', 477: 'archive' });
  const c = classifyBlocked(PLAN_484_TWO, statusOf, '484', shippedAll);
  assert.equal(c.kind, 'promotable');
  assert.deepEqual(c.ids, ['474', '477']);
  assert.deepEqual(c.openIds, []);
});

test('classifyBlocked: one blocker still open → blocked', () => {
  const statusOf = corpus({ 474: 'in-progress', 477: 'archive' });
  const c = classifyBlocked(PLAN_484_TWO, statusOf, '484', shippedAll);
  assert.equal(c.kind, 'blocked');
  assert.deepEqual(c.openIds, ['474']);
});

test('classifyBlocked: all blockers archived-and-shipped but a non-plan gate remains → review (do not auto-move)', () => {
  const body = '**Blocked-by:** plan 479 + operator green-light to promote to ready/';
  const c = classifyBlocked(body, corpus({ 479: 'archive' }), '510', shippedAll);
  assert.equal(c.kind, 'review');
  assert.equal(c.gate, true);
});

// ── plan 1836: shipped-vs-closed — archive/ presence alone does not prove the
// blocking work landed (a plan can be archived SUPERSEDED / abandoned without
// ever shipping). Mirrors the queue-drain.test.mjs cases plan 1819 added.

test('isShippedArchiveContent: only the exact ✅ COMPLETED stamp counts as shipped', () => {
  assert.equal(
    isShippedArchiveContent(
      '# archived upstream\n\n**Status:** ✅ COMPLETED — archived 2026-07-01 (done-worktree).\n',
    ),
    true,
  );
  assert.equal(
    isShippedArchiveContent(
      '# archived upstream\n\n**Status:** 🗄️ SUPERSEDED by plan 1900 — folded in, not executed standalone.\n',
    ),
    false,
  );
  assert.equal(isShippedArchiveContent('# archived upstream (no Status line at all)\n'), false);
});

test('ARCHIVE_COMPLETED_RX stays byte-identical to queue-drain.mjs’s independently-maintained copy', () => {
  assert.equal(ARCHIVE_COMPLETED_RX.source, QUEUE_DRAIN_ARCHIVE_COMPLETED_RX.source);
  assert.equal(ARCHIVE_COMPLETED_RX.flags, QUEUE_DRAIN_ARCHIVE_COMPLETED_RX.flags);
});

// plan 2174 (sonnet-review CONFIRMED reuse finding): queue-drain.mjs cannot import
// STRIKETHROUGH_RX from blocked-by-lib.mjs either (same sibling byte-share
// constraint as ARCHIVE_COMPLETED_RX above) — pin the two independently-maintained
// copies identical, same pattern as the test above.
test('STRIKETHROUGH_RX stays byte-identical to queue-drain.mjs’s independently-maintained copy', () => {
  assert.equal(STRIKETHROUGH_RX.source, QUEUE_DRAIN_STRIKETHROUGH_RX.source);
  assert.equal(STRIKETHROUGH_RX.flags, QUEUE_DRAIN_STRIKETHROUGH_RX.flags);
});

// plan 2180 (sonnet-review CONFIRMED finding during plan 2174's work): queue-drain.mjs's
// Blocked-by read used to be a non-global, first-match-only regex — a second
// **Blocked-by:** line naming a genuinely open blocker was silently invisible to that
// oracle, unlike this file's blockedByLines/blockedByText which join ALL such lines.
// queue-drain.mjs now adopts the SAME wider, global regex as this file's own
// BLOCKED_BY_LINE_RE (rather than merely widening its old narrower literal) so the two
// oracles read a multi-Blocked-by-line body identically. Byte-identity of the regex
// literal alone is dispositive proof the two oracles join the SAME lines (matchAll over
// the same string with byte-identical regexes cannot diverge) — a separate joined-text
// equality test over the PLAN_484 fixture would be a mathematical corollary of this one,
// not an independent guarantee (sonnet-review simplification finding), so it is not
// duplicated here.
test('BLOCKED_BY_LINE_RE stays byte-identical to queue-drain.mjs’s independently-maintained copy', () => {
  assert.equal(BLOCKED_BY_LINE_RE.source, QUEUE_DRAIN_BLOCKED_BY_LINE_RE.source);
  assert.equal(BLOCKED_BY_LINE_RE.flags, QUEUE_DRAIN_BLOCKED_BY_LINE_RE.flags);
});

test('classifyBlocked: isShipped defaults to `() => false` — an archived blocker with no isShipped wired stays blocked (fail-safe)', () => {
  const statusOf = corpus({ 474: 'archive', 477: 'archive' });
  const c = classifyBlocked(PLAN_484_TWO, statusOf, '484'); // isShipped omitted
  assert.equal(c.kind, 'blocked');
  assert.deepEqual(c.openIds, ['474', '477']);
});

test('classifyBlocked: a blocker archived but NOT shipped (SUPERSEDED, isShipped → false) stays blocked, not promotable', () => {
  const body = '**Blocked-by:** plan 1760 (in flight)';
  const statusOf = corpus({ 1760: 'archive' });
  const isShipped = (id) => id !== '1760'; // 1760 archived-but-not-shipped; everything else would be
  const c = classifyBlocked(body, statusOf, '1790', isShipped);
  assert.equal(c.kind, 'blocked');
  assert.deepEqual(c.openIds, ['1760']);
});

test('classifyBlocked: a multi-blocker line is promotable only when EVERY archived blocker is also shipped', () => {
  const body = '**Blocked-by:** plan 1055 and plan 1541';
  const statusOf = corpus({ 1055: 'archive', 1541: 'archive' });
  // 1055 shipped, 1541 archived-but-not-shipped (e.g. superseded)
  const partiallyShipped = (id) => id === '1055';
  const c = classifyBlocked(body, statusOf, '1790', partiallyShipped);
  assert.equal(c.kind, 'blocked');
  assert.deepEqual(c.openIds, ['1541']);
});

test('makeArchiveIsShipped: lazily reads content via the provided readFile, memoized per id', () => {
  const relById = new Map([
    ['1760', 'docs/superpowers/plans/archive/1760-Other-upstream.md'],
    ['1761', 'docs/superpowers/plans/archive/1761-Other-superseded.md'],
  ]);
  const contents = {
    'docs/superpowers/plans/archive/1760-Other-upstream.md':
      '**Status:** ✅ COMPLETED — archived 2026-07-01.\n',
    'docs/superpowers/plans/archive/1761-Other-superseded.md':
      '**Status:** 🗄️ SUPERSEDED by plan 1900.\n',
  };
  let reads = 0;
  const readFile = (rel) => {
    reads += 1;
    return contents[rel];
  };
  const isShipped = makeArchiveIsShipped(relById, readFile);
  assert.equal(isShipped('1760'), true);
  assert.equal(isShipped('1761'), false);
  assert.equal(isShipped('1760'), true); // memoized — no re-read
  assert.equal(isShipped('9999'), false); // unknown id — no rel, conservative false
  assert.equal(reads, 2, 'each id with a known rel is read exactly once');
});

test('classifyBlocked: a pure trip/calendar gate with no plan id → none (not our concern)', () => {
  const body =
    '**Blocked-by:** first natural price-page change — monthly-render-refresh.ps1 cron surfaces ≥1 changed record';
  const c = classifyBlocked(body, corpus({}), '213');
  assert.equal(c.kind, 'none');
  assert.deepEqual(c.ids, []);
});

// ── plan 1065: cost is never a blocker ───────────────────────────────────────
// Spend is governed solely by the 💰 Cost-forecast banner + the drain's pause-on->$5,
// never by Blocked-by. So a gate keyword whose ONLY rationale is cost ("operator-gated
// on the ~$8-10 spend") must NOT hold a plan whose plan-blockers have all cleared.

test('hasNonPlanGate: an operator gate whose ONLY rationale is cost is NOT a gate (cost-only → stripped)', () => {
  assert.equal(
    hasNonPlanGate(
      '**Blocked-by:** plan 1061 must land first; then operator-gated on the ~$8-10 claude -p spend.',
    ),
    false,
  );
});

test('hasNonPlanGate: a non-cost operator decision survives cost-stripping → still a gate', () => {
  // a clause with a decision verb and NO cost language is untouched
  assert.equal(
    hasNonPlanGate('**Blocked-by:** plan 479; operator must approve the scope before this runs.'),
    true,
  );
  // a decision gate bundled with cost via a `+` conjunction keeps the decision half
  assert.equal(
    hasNonPlanGate('**Blocked-by:** operator green-light on scope + cost approval (~$8 spend)'),
    true,
  );
});

test('classifyBlocked: blockers archived + ONLY a cost gate → promotable (cost is not a blocker)', () => {
  const body =
    '**Blocked-by:** plan 1061 must land first; then operator-gated on the ~$8-10 claude -p spend.';
  const c = classifyBlocked(body, corpus({ 1061: 'archive' }), '1062', shippedAll);
  assert.equal(c.kind, 'promotable');
});

test('classifyBlocked: a genuine operator-DECISION gate still → review', () => {
  const body = '**Blocked-by:** plan 479; operator must approve the scope before this runs.';
  const c = classifyBlocked(body, corpus({ 479: 'archive' }), '510', shippedAll);
  assert.equal(c.kind, 'review');
});

// DANGER cases (code-review wmct563vc, finding #1): a genuine non-cost DECISION gate
// bundled with cost language in the SAME clause — joined by a comma, by "and", or with
// no delimiter at all — must NOT be stripped to promotable. A false promote here lets
// done-worktree auto-move a still-held plan into ready/ for the autonomous drain.
test('hasNonPlanGate: a decision gate joined to cost by "and" survives → still a gate', () => {
  assert.equal(
    hasNonPlanGate(
      '**Blocked-by:** operator must green-light the larger scope and approve the ~$8 spend',
    ),
    true,
  );
});

test('hasNonPlanGate: a decision gate comma-joined to cost survives → still a gate', () => {
  assert.equal(hasNonPlanGate('**Blocked-by:** operator green-light scope, ~$8-10 spend'), true);
});

test('hasNonPlanGate: a decision gate bundled with cost in ONE undelimited clause survives', () => {
  // the hardest case: no `.`/`;`/`,`/`+`/`and` between the decision object and the cost
  assert.equal(
    hasNonPlanGate('**Blocked-by:** operator must approve the scope before the $8 spend'),
    true,
  );
});

test('classifyBlocked: blockers archived but a scope-decision bundled with cost → review (NOT promotable)', () => {
  const body =
    '**Blocked-by:** plan 479; operator must green-light the new scope and approve the ~$8 spend.';
  const c = classifyBlocked(body, corpus({ 479: 'archive' }), '511', shippedAll);
  assert.equal(c.kind, 'review');
});

// --- plan 2378 step 7: the trailing delimiter is MANDATORY ---------------------------
// The prior `Blocked-by(?=[:*\s]|$)` lookahead accepted a bare line-initial token
// followed by a SPACE, so ordinary wrapped prose parsed as a declaration. The corpus
// scan at filing time found 4 such hits and ALL of them were meta-plans ABOUT this
// machinery (2378 itself + archived 161/2166/2180) — the false-positive class was
// systematically aimed at exactly the plans that touch it. 2378 excluded ITSELF from
// the fable drain that way (`exclude: malformed`).

test('2378: prose that wraps onto a line starting with a bare `Blocked-by ` is NOT a declaration', () => {
  // Verbatim shape from archived plan 2166 — the real false positive, not a synthetic one.
  const body = [
    '# 2166 bundle-component capture',
    '',
    'The header note is stale and the sentence below wraps such that the token leads a line:',
    'Blocked-by nothing is stale (superseded by the Blocked-by header — the 2147 vocabulary',
    'this plan ports is not on master).',
  ].join('\n');
  assert.deepEqual(blockedByLines(body), []);
});

test('2378: an indented prose line starting with the bare token is NOT a declaration', () => {
  // Verbatim shape from archived plan 2180.
  const body = '# 2180\n\n  Blocked-by text for the `PLAN_484` fixture — asserted by a test\n';
  assert.deepEqual(blockedByLines(body), []);
});

test('2378: the token followed by a backtick-quoted phrase is NOT a declaration', () => {
  // Verbatim shape from archived plan 161.
  const body = '# 161\n\nBlocked-by `plan-209 landing` (was originally `plan-009`)\n';
  assert.deepEqual(blockedByLines(body), []);
});

test('2378: a bare `Blocked-by` alone on a line is NOT a declaration', () => {
  assert.deepEqual(blockedByLines('# x\n\nBlocked-by\n'), []);
});

test('2378: the PARENTHETICAL-qualifier declaration form still parses (14 corpus plans use it)', () => {
  // This is why the tightening is "token + optional qualifier + delimiter" and not the
  // simpler "next char must be : or *" — that would have silently stopped parsing every
  // qualified declaration in the corpus.
  const cases = [
    [
      '**Blocked-by (CLEARED):** both originals were blocked on plan 1220',
      'both originals were blocked on plan 1220',
    ],
    [
      '**Blocked-by (unblock: decision):** operator must approve the scope',
      'operator must approve the scope',
    ],
    ['**Blocked-by (soft):** plan 544 should land first', 'plan 544 should land first'],
    ['**Blocked-by (must land before the clean re-extract):** plan 999', 'plan 999'],
    [
      '**Blocked-by (stale at close):** 1752-Infra-seam-guard.md — F0 is the same defect',
      '1752-Infra-seam-guard.md — F0 is the same defect',
    ],
  ];
  for (const [line, wantText] of cases) {
    assert.deepEqual(blockedByLines(`# x\n\n${line}\n`), [wantText], line);
  }
});

test('2378: the qualifier is EXCLUDED from the captured text, so its words cannot be misread as blocker content', () => {
  // Before the tightening the capture leaked the qualifier in as `(RESOLVED 2026-07-17):** …`,
  // putting a bare year in front of referencedBlockerIds' `\d{3,}` scan.
  assert.deepEqual(
    blockedByLines('# x\n\n**Blocked-by (RESOLVED 2026-07-17):** plan 1900 landed\n'),
    ['plan 1900 landed'],
  );
});

test('2378: every canonical declaration shape still parses', () => {
  const shapes = [
    '**Blocked-by:** plan 477',
    '> **Blocked-by:** plan 477',
    '**Blocked-by**: plan 477',
    '**Blocked-by** plan 477',
    'Blocked-by: plan 477',
  ];
  for (const s of shapes) assert.deepEqual(blockedByLines(`# x\n\n${s}\n`), ['plan 477'], s);
});

test('2378: the retired `**Blocked-by-plan:**` variant stays unmatched (anti-drift property preserved)', () => {
  assert.deepEqual(blockedByLines('# x\n\n**Blocked-by-plan:** 477\n'), []);
  assert.deepEqual(blockedByLines('# x\n\n**Blocked-by-date:** 2026-07-25\n'), []);
});

// --- plan 2378 review fix: the DROP must recognize what the MATCHER recognizes ---------
//
// move-plan's promote path calls plan-body-state's dropBlockedBy, and the plan-2378
// write-time gate then re-reads the same body with BLOCKED_BY_LINE_RE. If the drop is
// narrower than the matcher, a promotion leaves a line the gate then refuses — turning a
// routine `move-plan <id> ready` into a BoardInvariantError. plan-body-state.mjs cannot
// IMPORT this module (it is tandapp-adopted byte-identical, blocked-by-lib is not), so it
// carries a ported copy; this pins the two together.

test('2378: dropBlockedBy removes every sanctioned declaration form the matcher accepts', async () => {
  const { dropBlockedBy } = await import('./plan-body-state.mjs');
  const forms = [
    '**Blocked-by:** plan 477',
    '> **Blocked-by:** plan 477 must land first',
    'Blocked-by: plan 477',
    '**Blocked-by (soft):** plan 477 should land first',
    '**Blocked-by (unblock: decision):** operator approves scope',
    '**Blocked-by** plan 477',
  ];
  for (const line of forms) {
    const body = `# x\n\n> 🟩 **SEED-WRITE: NO**\n\n${line}\n\n## Task\n\nbody\n`;
    const out = dropBlockedBy(body);
    assert.deepEqual(blockedByLines(out), [], `dropBlockedBy left a line for: ${line}`);
    assert.match(out, /## Task/, 'the rest of the body survives');
    assert.match(out, /SEED-WRITE/, 'the banner survives');
  }
});

test('2378: dropBlockedBy does NOT eat a prose line that merely starts with the token', async () => {
  const { dropBlockedBy } = await import('./plan-body-state.mjs');
  const body = '# x\n\nBlocked-by nothing is stale (superseded by the header)\nnext line\n';
  assert.equal(dropBlockedBy(body), body);
});

test('2378: dropBlockedBy still strips MULTIPLE stacked declaration lines', async () => {
  const { dropBlockedBy } = await import('./plan-body-state.mjs');
  const out = dropBlockedBy('# x\n\n**Blocked-by:** plan 1\n> **Blocked-by:** plan 2\n\n## Task\n');
  assert.deepEqual(blockedByLines(out), []);
});

// ── plan 2446: blocked-by-lib.mjs strips frontmatter AND close-out tails at its OWN
// seam, so done-worktree.mjs's promoteWaitingBlocked and lint-stale-blocked.mjs (both
// of which pass RAW file content, unlike queue-drain.mjs which already pre-strips)
// inherit correct scoping without a per-caller strip call. ──────────────────────────

test('2446: a frontmatter `summary:` block scalar quoting "Blocked-by:" is never read as the plan\'s own declaration, in every exported entry point', () => {
  const content = [
    '---',
    'summary: |',
    '  quoting an earlier draft that said:',
    '  Blocked-by: plan 999 landing',
    '  …no longer true.',
    '---',
    '',
    '# A plan',
    '',
    'No real blockers here.',
  ].join('\n');
  assert.deepEqual(blockedByLines(content), []);
  assert.equal(blockedByText(content), '');
  assert.deepEqual(
    referencedBlockerIds(content, () => true),
    [],
  );
  assert.equal(hasNonPlanGate(content), false);
  const c = classifyBlocked(content, () => 'ready', '2446');
  assert.equal(c.kind, 'none');
});

test('2446: a REAL body `**Blocked-by:**` line still gates even when the plan ALSO carries frontmatter (every consumer, raw content in)', () => {
  const content = [
    '---',
    'summary: "ordinary summary, no Blocked-by lookalike"',
    '---',
    '',
    '# A plan',
    '',
    '**Blocked-by:** plan 2199 must land first',
  ].join('\n');
  assert.deepEqual(blockedByLines(content), ['plan 2199 must land first']);
  const statusOf = (id) => (id === '2199' ? 'in-progress' : null);
  const c = classifyBlocked(content, statusOf, '2446');
  assert.equal(c.kind, 'blocked');
  assert.deepEqual(c.openIds, ['2199']);
});

// ── the tail axis: a `**Blocked-by:**` line inside a `closeoutTailSpans` close-out
// tail does NOT gate the drainable body (same split-don't-sink reading plan 2368
// applied to the operator gates) — but is surfaced via tailOnlyBlockedByLines so a
// consumer can print a loud note instead of silently trusting the tail author.
// Fixture mirrors 2403's real close-out-tail section shape (archived plan 2403).

const TAIL_SHAPED = (bodyBlockedBy, tailBlockedBy) =>
  [
    '# A plan',
    '',
    '## Scope',
    '',
    bodyBlockedBy,
    '',
    "## Close-out follow-up (operator-local tail — split-don't-sink)",
    '',
    tailBlockedBy,
    '',
    'The unit-test acceptance above is the cloud-drainable body.',
    '',
    '## Verification',
    '',
    'node --test scripts/…',
  ].join('\n');

test('2446: a Blocked-by line INSIDE a close-out tail does not gate the drainable body, but is surfaced by tailOnlyBlockedByLines', () => {
  const content = TAIL_SHAPED('No real blockers in the body.', '**Blocked-by:** plan 3000');
  assert.deepEqual(blockedByLines(content), [], 'tail-only line excluded from the scoped scan');
  const c = classifyBlocked(content, () => 'in-progress', '2446');
  assert.equal(c.kind, 'none', 'the tail Blocked-by must not gate the body');
  assert.deepEqual(tailOnlyBlockedByLines(content), ['plan 3000']);
});

test('2446: a real BODY Blocked-by still gates even when the tail ALSO carries its own (unrelated) Blocked-by', () => {
  const content = TAIL_SHAPED(
    '**Blocked-by:** plan 2199 must land first',
    '**Blocked-by:** plan 3000 (operator-local follow-up dependency, not the body’s)',
  );
  const statusOf = (id) => (id === '2199' ? 'in-progress' : id === '3000' ? 'ready' : null);
  const c = classifyBlocked(content, statusOf, '2446');
  assert.equal(c.kind, 'blocked');
  assert.deepEqual(c.openIds, ['2199'], 'only the body blocker counts — 3000 never enters ids');
  assert.deepEqual(tailOnlyBlockedByLines(content), [
    'plan 3000 (operator-local follow-up dependency, not the body’s)',
  ]);
});

test('2446: tailOnlyBlockedByLines is empty when there is no close-out tail at all, or the tail carries no Blocked-by line', () => {
  assert.deepEqual(tailOnlyBlockedByLines('# x\n\n**Blocked-by:** plan 477\n'), []);
  const noBlockerInTail = TAIL_SHAPED('**Blocked-by:** plan 477', 'purely descriptive prose.');
  assert.deepEqual(tailOnlyBlockedByLines(noBlockerInTail), []);
});

test('2446: a duplicated Blocked-by line text both inside and outside a tail is diffed as a multiset, not double-counted', () => {
  // Same declaration text appears twice — once in the body, once (verbatim) in the
  // tail. The body copy must survive scoping; only the tail copy is "tail-only".
  const line = '**Blocked-by:** plan 477';
  const content = TAIL_SHAPED(line, line);
  assert.deepEqual(blockedByLines(content), ['plan 477'], 'the body copy is retained');
  assert.deepEqual(tailOnlyBlockedByLines(content), ['plan 477'], 'the tail copy is reported once');
});

// Cross-module parity: blocked-by-lib.mjs's tail-scoped `blockedByText` and
// queue-drain.mjs's own (independently-maintained, ported-regex) `extractBlockedByLine`
// — reached here via the exported `parseDrainMeta` — must agree on the SAME content.
// Both apply the SAME `closeoutTailSpans`/tail-scoping wrapper: this file imports
// queue-drain.mjs's own `tailScopedBody`/`tailOnlyBlockedByLines` directly (plan
// 2543 — before this, each file kept an independently-maintained copy of the
// multiset-diff algorithm, pinned identical only by this test; now there is one
// algorithm, so a divergence here would mean the import itself broke, not that a
// second copy drifted). Only the ported `BLOCKED_BY_LINE_RE` literal remains
// independently maintained (the one-directional tandapp-adopt constraint still
// applies to it), already pinned byte-identical above. This is the plan-1836-style
// cross-module identity check for the tail axis, the same spirit as the
// BLOCKED_BY_LINE_RE/ARCHIVE_COMPLETED_RX/STRIKETHROUGH_RX byte-identity tests
// already in this file.
test('2446: blocked-by-lib.mjs and queue-drain.mjs agree on tail-scoped Blocked-by extraction for the same content', () => {
  const content = TAIL_SHAPED(
    '**Blocked-by:** plan 2199 must land first',
    '**Blocked-by:** plan 3000 (tail-only, must not count)',
  );
  const meta = parseDrainMeta('2446-Coord-thing.md', content, {});
  assert.equal(meta.blockedBy, 'plan 2199 must land first');
  assert.equal(blockedByText(content), 'plan 2199 must land first');
  assert.match(meta.tailBlockedBySkipped, /3000/);
  assert.deepEqual(tailOnlyBlockedByLines(content), ['plan 3000 (tail-only, must not count)']);
});

// ── plan 2543: classifyBlocked now computes its tail-scoped Blocked-by lines ONCE
// and threads them through the id-extraction, gate-detection, and struck-token
// checks instead of each independently re-deriving them from `content`. These
// tests pin that the threaded result stays byte-identical to what independently
// calling the still-public referencedBlockerIds/hasNonPlanGate on the SAME content
// would give — the exact property a caching/threading bug (passing a stale or
// wrongly-scoped value into one of the three internal call sites) would break.
test('2543: classifyBlocked.gate matches hasNonPlanGate(content) whenever a plan-id blocker (struck or open) is in play — the two intentionally diverge only on the pure id-less "none" path (gate forced false, see the early-return comment)', () => {
  const cases = [
    // ids present -> the openIds/gate branch always runs the real gate value.
    [
      '**Blocked-by:** 477 (waiting on slot availability data to stabilise)',
      corpus({ 477: 'ready' }),
    ],
    [PLAN_484, corpus({ 477: 'archive', 474: 'archive' })],
    // struck plan-id + live gate -> the review path, also the real gate value.
    ['**Blocked-by:** ~~2123~~ operator must re-approve scope', corpus({ 2123: 'archive' })],
    // struck plan-id, gate struck away too -> 'none', but gate is genuinely false
    // (not merely forced) since hasNonPlanGate agrees.
    ['**Blocked-by:** ~~operator must approve~~ CLEARED — auto-promotable now.', corpus({})],
  ];
  for (const [content, statusOf] of cases) {
    const c = classifyBlocked(content, statusOf, null, shippedAll);
    assert.equal(c.gate, hasNonPlanGate(content), `gate mismatch for: ${content}`);
  }
  // Pure id-less gate lines (no plan-id ever named) — classifyBlocked's early return
  // intentionally reports gate:false ("not our concern") even though hasNonPlanGate
  // on the same content is true; asserting the DIVERGENCE here (not equality) is the
  // point — a threading bug that accidentally started propagating the real gate
  // value onto this path would silently change 'none' plans into 'review'.
  for (const content of [
    '**Blocked-by:** operator availability for the manual capture',
    '**Blocked-by:** cron surfaces ≥1 changed record',
  ]) {
    const c = classifyBlocked(content, corpus({}), null, shippedAll);
    assert.equal(c.kind, 'none');
    assert.equal(c.gate, false);
    assert.equal(
      hasNonPlanGate(content),
      true,
      `expected this fixture to be a real gate: ${content}`,
    );
  }
});

// A test asserting classifyBlocked.ids === referencedBlockerIds(...) was cut here
// (sonnet-review CONFIRMED finding, plan 2543): both now delegate to the same
// idsFromLines(), so the two agreeing is a mathematical corollary of that sharing,
// not an independent guarantee — precisely the "not duplicated here" convention this
// file already documents at the STRIKETHROUGH_RX/referencedBlockerIds precedent
// above (plan 2180). Likewise cut: a standalone struck-token "review" regression
// using the exact fixture already covered by the pre-existing test above ("sonnet-
// review regression — a struck plan-id blocker with a live UN-struck gate surfaces
// as review, not none") AND by a case in the loop-based gate test above it — a third
// copy of the same fact added no coverage.

// review fix F3 (6 findings): rewriteFirstBlockedByLine must be FRONTMATTER-SCOPED —
// every other reader in this file (blockedByLines -> tailScopedBody -> stripFrontmatter)
// scopes to the drainable body first, but the mutating helper ran BLOCKED_BY_LINE_RE over
// the RAW content, so on a body whose YAML `summary:` block scalar quotes a
// `**Blocked-by:**`-shaped line, the "first match" lands INSIDE frontmatter — corrupting
// the YAML — instead of on the real body declaration.
test('rewriteFirstBlockedByLine is frontmatter-scoped: a Blocked-by-shaped line inside a YAML summary: block scalar is never the "first match" — the frontmatter survives byte-identical and the BODY line is rewritten', () => {
  const withFrontmatterShadow =
    '---\n' +
    'summary: |\n' +
    '  Some long description of this plan.\n' +
    '  **Blocked-by:** plan 999 for context, not a real declaration.\n' +
    'stage: stub\n' +
    '---\n' +
    '\n' +
    '# Some plan\n' +
    '\n' +
    '**Blocked-by:** plan 500\n' +
    '\n' +
    'body text\n';

  const out = rewriteFirstBlockedByLine(
    withFrontmatterShadow,
    (oldLine) => `~~${oldLine}~~ CLEARED`,
  );

  // The frontmatter block (everything up to and including the closing `---`) must be
  // byte-identical — the decoy line inside the summary: scalar is untouched.
  const fenceEnd = withFrontmatterShadow.indexOf('\n---\n', 4) + '\n---\n'.length;
  const originalFrontmatter = withFrontmatterShadow.slice(0, fenceEnd);
  const outFrontmatter = out.slice(0, fenceEnd);
  assert.equal(
    outFrontmatter,
    originalFrontmatter,
    'the frontmatter block (including the decoy Blocked-by-shaped summary: line) must survive untouched',
  );
  assert.match(
    out,
    /summary: \|\n {2}Some long description of this plan\.\n {2}\*\*Blocked-by:\*\* plan 999 for context, not a real declaration\.\n/,
    'the decoy line inside the YAML summary: scalar is NOT struck through',
  );
  // The REAL body declaration is the one rewritten.
  assert.match(
    out,
    /~~\*\*Blocked-by:\*\* plan 500~~ CLEARED/,
    'the real body Blocked-by line (plan 500) is the one rewritten',
  );
  assert.ok(
    !/~~.*plan 999.*~~/.test(out),
    'the frontmatter decoy (plan 999) is never struck through',
  );
});

// ── plan 4324: the blockedBy / blockedReason frontmatter mirror ──────────────────────────────

const MIRROR_PLANS = [
  'docs/superpowers/plans/in-progress/4313-FABLE-Pipe-round2-fixes.md',
  'docs/superpowers/plans/archive/4299-Pipe-stage63-capture-wix.md',
  'docs/superpowers/plans/ready/4304-FABLE-Pipe-campaign-flag.md',
  'docs/superpowers/plans/waiting-blocked/4252-FABLE-Pipe-se-oracle-gap.md',
];
const mirrorPlan = (blockedByLine, extraFm = '') =>
  `---\nsummary: 'x'\nstage: specced\n${extraFm}---\n\n# Title\n\n` +
  `> 🟩 **SEED-WRITE: NO** — tooling.\n\n` +
  (blockedByLine == null ? '' : `**Blocked-by:** ${blockedByLine}\n\n`) +
  `## Body\n\ntext\n`;
const syncWb = (content, extra = {}) =>
  syncBlockedByMirror(content, {
    folder: 'waiting-blocked',
    basename: '4252-FABLE-Pipe-se-oracle-gap.md',
    planRels: MIRROR_PLANS,
    ...extra,
  });

test('mirror: a Blocked-by line naming ONE plan id → one wikilink to its current basename', () => {
  const r = syncWb(mirrorPlan('plan 4313 (round-2 fixes) — unblock: 4313 archived'));
  assert.deepEqual(r.mirror.blockedBy, ['[[4313-FABLE-Pipe-round2-fixes]]']);
  assert.deepEqual(r.mirror.unresolvedIds, []);
  assert.match(r.content, /^blockedBy: \["\[\[4313-FABLE-Pipe-round2-fixes\]\]"\]$/m);
  assert.match(
    r.content,
    /^blockedReason: "plan 4313 \(round-2 fixes\) — unblock: 4313 archived"$/m,
  );
  // the keys land INSIDE the frontmatter block, the body line is untouched
  assert.equal(readFrontmatterKey(r.content, 'blockedBy'), '["[[4313-FABLE-Pipe-round2-fixes]]"]');
  assert.ok(r.content.includes('**Blocked-by:** plan 4313 (round-2 fixes)'));
  assert.equal(r.changed, true);
});

test('mirror: TWO plan ids → two wikilinks, sorted by id', () => {
  const r = syncWb(mirrorPlan('plan 4313 and plan 4304 (the campaign flag)'));
  assert.deepEqual(r.mirror.blockedBy, [
    '[[4304-FABLE-Pipe-campaign-flag]]',
    '[[4313-FABLE-Pipe-round2-fixes]]',
  ]);
  assert.match(
    r.content,
    /^blockedBy: \["\[\[4304-FABLE-Pipe-campaign-flag\]\]", "\[\[4313-FABLE-Pipe-round2-fixes\]\]"\]$/m,
  );
});

test('mirror: ZERO plan ids (a pure external gate) → blockedBy is an EMPTY list, never omitted', () => {
  const r = syncWb(mirrorPlan('the vendor API contract being signed'));
  assert.deepEqual(r.mirror.blockedBy, []);
  assert.match(r.content, /^blockedBy: \[\]$/m);
  assert.match(r.content, /^blockedReason: "the vendor API contract being signed"$/m);
});

test('mirror: an ARCHIVED blocker resolves to its archive/ basename', () => {
  const r = syncWb(mirrorPlan('plan 4299 (the Wix capture)'));
  assert.deepEqual(r.mirror.blockedBy, ['[[4299-Pipe-stage63-capture-wix]]']);
});

test('mirror: a blocker id no tracked plan claims is NOT emitted (plan 4357) but reported unresolved', () => {
  const r = syncWb(mirrorPlan('plan 9876 and plan 4313'));
  assert.deepEqual(r.mirror.blockedBy, ['[[4313-FABLE-Pipe-round2-fixes]]']);
  assert.deepEqual(r.mirror.unresolvedIds, ['9876']);
});

test('mirror: a pass id (20260929-f1453a) never becomes a wikilink (plan 4357, the 4347 entry)', () => {
  const r = syncWb(mirrorPlan('plan 4313 lands; resume pass 20260929-f1453a from the branch'));
  assert.deepEqual(r.mirror.blockedBy, ['[[4313-FABLE-Pipe-round2-fixes]]']);
  assert.deepEqual(r.mirror.unresolvedIds, ['20260929']);
  assert.doesNotMatch(r.content, /20260929\]\]/);
});

test('mirror: a line naming no real plan mirrors an empty blockedBy list', () => {
  const r = syncWb(mirrorPlan('origin/master red on rule 35a, pass 20260929-abc'));
  assert.deepEqual(r.mirror.blockedBy, []);
});

// ── plan 4357: blockedByNamesPlan ────────────────────────────────────────────────────────────

const REAL = new Set(['4313', '4345', '4252']);
const isReal = (id) => REAL.has(id);

test('blockedByNamesPlan: zero ids, a condition-only line, empty/undefined → false', () => {
  assert.equal(blockedByNamesPlan('master is red on frontend rule 35a', isReal), false);
  assert.equal(blockedByNamesPlan('', isReal), false);
  assert.equal(blockedByNamesPlan(undefined, isReal), false);
});

test('blockedByNamesPlan: one id, two ids → true', () => {
  assert.equal(blockedByNamesPlan('plan 4345 lands', isReal), true);
  assert.equal(blockedByNamesPlan('4313 + 4345', isReal), true);
});

test('blockedByNamesPlan: an id that resolves to no plan does NOT count (typo / pass id)', () => {
  assert.equal(blockedByNamesPlan('plan 9876 lands', isReal), false);
  assert.equal(blockedByNamesPlan('resume pass 20260929-f1453a', isReal), false);
  assert.equal(blockedByNamesPlan('plan 9876 and plan 4345', isReal), true);
});

test("blockedByNamesPlan: the plan's own id alone does not count", () => {
  assert.equal(blockedByNamesPlan('plan 4252 itself', isReal, '4252'), false);
  assert.equal(blockedByNamesPlan('plan 4252 and plan 4345', isReal, '4252'), true);
});

test('blockedByNamesPlan: an id plus condition text → true', () => {
  assert.equal(
    blockedByNamesPlan('plan 4345 lands, then master green on standing-rules-sanity', isReal),
    true,
  );
});

test('blockedByNamesPlan: agrees with referencedBlockerIds on the same text (one extractor)', () => {
  for (const text of ['plan 4345 lands', 'master red', '4313 + 4345', 'plan 9876']) {
    assert.equal(
      blockedByNamesPlan(text, isReal),
      referencedBlockerIds(`**Blocked-by:** ${text}\n`, isReal).length > 0,
    );
  }
});

test('makePlanBasenameResolver.has: true for a claimed id (ambiguous included), false otherwise', () => {
  const r = makePlanBasenameResolver([
    'docs/superpowers/plans/ready/4313-A.md',
    'docs/superpowers/plans/archive/4313-B.md',
  ]);
  assert.equal(r.has('4313'), true);
  assert.equal(r('4313'), null);
  assert.equal(r.has('9999'), false);
});

test('mirror: an id claimed by two DIFFERENT basenames is ambiguous → unresolved, never guessed', () => {
  const r = syncWb(mirrorPlan('plan 4313'), {
    planRels: [...MIRROR_PLANS, 'docs/superpowers/plans/archive/4313-Other-dup.md'],
  });
  assert.deepEqual(r.mirror.blockedBy, ['[[4313]]']);
  assert.deepEqual(r.mirror.unresolvedIds, ['4313']);
});

test('mirror: the plan never lists ITSELF, and struck ids never extract', () => {
  const r = syncWb(mirrorPlan('~~plan 4304~~ plan 4313 (4252 reruns after)'));
  assert.deepEqual(r.mirror.blockedBy, ['[[4313-FABLE-Pipe-round2-fixes]]']);
  assert.doesNotMatch(r.mirror.blockedReason, /~~|4304/);
});

test('mirror: blockedReason strips emphasis, collapses whitespace, caps at 160 code points', () => {
  const long = `plan 4313 **must** land — ${'x'.repeat(300)}`;
  const r = syncWb(mirrorPlan(long));
  const reason = r.mirror.blockedReason;
  assert.equal(Array.from(reason).length, BLOCKED_REASON_MAX);
  assert.ok(reason.endsWith('…'));
  assert.ok(reason.startsWith('plan 4313 must land'));
  // an emoji straddling the cap is never split into a lone surrogate
  const emoji = blockedReasonFromText('🟥'.repeat(200));
  assert.equal(Array.from(emoji).length, BLOCKED_REASON_MAX);
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(emoji));
});

test('mirror: the frontmatter quoting survives quotes and backslashes (valid JSON scalar)', () => {
  const r = syncWb(mirrorPlan('plan 4313 ("the \\ fix")'));
  const line = r.content.split('\n').find((l) => l.startsWith('blockedReason: '));
  assert.equal(JSON.parse(line.slice('blockedReason: '.length)), 'plan 4313 ("the \\ fix")');
});

test('mirror: idempotent — a second sync of the synced content changes nothing', () => {
  const once = syncWb(mirrorPlan('plan 4313')).content;
  const twice = syncWb(once);
  assert.equal(twice.changed, false);
  assert.equal(twice.content, once);
});

test('mirror: STRIPPED when the plan is outside waiting-blocked/ (move out)', () => {
  const synced = syncWb(mirrorPlan('plan 4313')).content;
  for (const folder of [
    'ready',
    'in-progress',
    'pending-approval',
    'waiting-operator',
    'archive',
  ]) {
    const r = syncBlockedByMirror(synced, { folder, planRels: MIRROR_PLANS });
    assert.equal(r.mirror, null, folder);
    assert.equal(hasFrontmatterKey(r.content, 'blockedBy'), false, folder);
    assert.equal(hasFrontmatterKey(r.content, 'blockedReason'), false, folder);
    assert.ok(r.content.includes('**Blocked-by:** plan 4313'), 'body line untouched');
  }
  assert.equal(stripBlockedByMirror(synced), mirrorPlan('plan 4313'));
});

test('mirror: STRIPPED from a waiting-blocked/ plan whose Blocked-by line was removed', () => {
  const synced = syncWb(mirrorPlan('plan 4313')).content;
  const lineGone = synced.replace('**Blocked-by:** plan 4313\n\n', '');
  const r = syncWb(lineGone);
  assert.equal(r.mirror, null);
  assert.equal(r.content, mirrorPlan(null));
});

test('mirror: a waiting-blocked/ plan whose only line self-declares cleared carries no mirror', () => {
  for (const line of [
    'none — 4313 landed 2026-09-28 (merge abc).',
    'RESOLVED — plan 4313 archived',
    '~~plan 4313~~ CLEARED 2026-09-28',
    '~~plan 4313 (the fix)~~',
  ]) {
    assert.equal(syncWb(mirrorPlan(line)).mirror, null, line);
  }
  // …but a later LIVE line on the same body still mirrors
  const stacked = mirrorPlan('none — 4299 landed').replace(
    '## Body',
    '**Blocked-by:** plan 4313\n\n## Body',
  );
  assert.deepEqual(syncWb(stacked).mirror.blockedBy, ['[[4313-FABLE-Pipe-round2-fixes]]']);
});

test('mirror: a strip never fabricates a frontmatter block; a category subfolder is its status', () => {
  const bare = '# Title\n\n**Blocked-by:** plan 4313\n';
  assert.equal(syncBlockedByMirror(bare, { folder: 'ready' }).content, bare);
  // the caller passes the STATUS folder; plan-listing thunk is only read when a mirror is written
  let listed = 0;
  const r = syncBlockedByMirror(mirrorPlan('plan 4313'), {
    folder: 'ready',
    planRels: () => {
      listed++;
      return MIRROR_PLANS;
    },
  });
  assert.equal(r.changed, false);
  assert.equal(listed, 0, 'a strip must not list the plan corpus');
});

test('mirror: CRLF bodies round-trip CRLF', () => {
  const crlf = mirrorPlan('plan 4313').replace(/\n/g, '\r\n');
  const out = syncWb(crlf).content;
  assert.ok(out.includes('\r\nblockedBy: '));
  assert.ok(!/[^\r]\n/.test(out), 'no bare LF introduced');
});

test('mirror: computeBlockedByMirror is null outside waiting-blocked and resolves lazily', () => {
  assert.equal(computeBlockedByMirror(mirrorPlan('plan 4313'), { folder: 'ready' }), null);
  const resolved = [];
  const m = computeBlockedByMirror(mirrorPlan('plan 4313'), {
    folder: 'waiting-blocked',
    resolveBasename: (id) => (resolved.push(id), null),
  });
  assert.deepEqual(resolved, ['4313']);
  assert.deepEqual(m.blockedBy, ['[[4313]]']);
});

test('makePlanBasenameResolver: ignores a dateless legacy basename and non-.md paths', () => {
  const resolve = makePlanBasenameResolver([
    'docs/superpowers/plans/archive/2026-05-17-legacy.md',
    'docs/superpowers/plans/_dashboard.base',
    'docs/superpowers/plans/ready/4304-FABLE-Pipe-campaign-flag.md',
  ]);
  assert.equal(resolve('2026'), null);
  assert.equal(resolve('4304'), '4304-FABLE-Pipe-campaign-flag');
});

test('mirror: hand-duplicated mirror keys collapse to ONE line each (gpt-review 2b6208)', () => {
  const dup = mirrorPlan(
    'plan 4313',
    'blockedBy: ["[[4313-FABLE-Pipe-round2-fixes]]"]\nblockedBy: ["[[stale]]"]\n' +
      'blockedReason: "plan 4313"\nblockedReason: "stale"\n',
  );
  const r = syncWb(dup);
  assert.equal(r.changed, true, 'a stale duplicate is drift even when the first copy matches');
  assert.equal((r.content.match(/^blockedBy:/gm) || []).length, 1);
  assert.equal((r.content.match(/^blockedReason:/gm) || []).length, 1);
  assert.doesNotMatch(r.content, /stale/);
  assert.equal(syncWb(r.content).changed, false, 'idempotent after the collapse');
  // and a strip removes EVERY copy
  const stripped = syncBlockedByMirror(dup, { folder: 'ready' }).content;
  assert.doesNotMatch(stripped, /^blocked(By|Reason):/m);
});

// ── plan 4324: phantom-blocker shapes the shared extractor now ignores ──────────────────────
// The frontmatter mirror made these visible as wrong links; the fix is in the ONE extractor
// (idsFromLines → referencedBlockerIds / classifyBlocked), not a mirror-only variant.
const idsOf = (line) => referencedBlockerIds(`**Blocked-by:** ${line}\n`, () => true);

test('extractor: the real reference forms still count', () => {
  assert.deepEqual(idsOf('plan 4313'), ['4313']);
  assert.deepEqual(idsOf('plans 4320 and 4321'), ['4320', '4321']);
  assert.deepEqual(idsOf('4249 landing'), ['4249']);
  assert.deepEqual(idsOf('#4313'), ['4313']);
  assert.deepEqual(idsOf('plan-4313'), ['4313']);
  assert.deepEqual(idsOf('4313-FABLE-Pipe-round2-fixes'), ['4313']);
  assert.deepEqual(idsOf('1551/1552/1554 ready'), ['1551', '1552', '1554']);
  assert.deepEqual(idsOf('plan 2026 lands'), ['2026'], 'a bare 2026 with no date context is an id');
});

test('extractor: a number inside a letter-led hyphen/slash-joined name is NOT a plan id', () => {
  // plan 4288's real line: its own branch name used to read back as "blocked by 4281"
  assert.deepEqual(
    idsOf(
      'plan 4320 and plan 4321 — unblock: both land → adopt branch ' +
        'worktree-4288-FABLE-DQ-se-rerun-4281-booking-twin-cohort, rerun the roster',
    ),
    ['4320', '4321'],
  );
  assert.deepEqual(idsOf('plan 4313, see docs/superpowers/plans/ready/4299-x.md and record-087'), [
    '4313',
  ]);
  assert.deepEqual(idsOf('plan 4304 — unblock: 4304 lands on origin/master'), ['4304']);
  // …the same inside a parenthetical (the basename cue no longer grounds a branch-embedded id)
  assert.deepEqual(idsOf('plan 4299 (lives on its branch worktree-4299-Pipe-x-4281-y)'), ['4299']);
});

test('extractor: a 19xx/20xx year inside a calendar date is NOT a plan id', () => {
  for (const line of [
    'plan 4304 — run batch 1 before 31 October 2026',
    'plan 4323 landed — run task 2 in October 2026 or task 3 on/after 2026-11-01',
    'plan 4304 in Oct. 2026',
    'plan 4304 (2026 oktober)',
    'plan 4304 due 28/09/2026',
    'plan 4304 due 2026/09',
    'plan 4304 due 2026-09',
    'plan 4304, Sept 30, 2026',
  ]) {
    assert.deepEqual(idsOf(line), [line.match(/^plan (\d+)/)[1]], line);
  }
});

test('extractor: classifyBlocked stops treating branch/date numerals as blockers', () => {
  const content = `**Blocked-by:** plan 4320 — adopt branch worktree-4288-x-4281-y before October 2026\n`;
  const statusOf = (id) => ({ 4320: 'ready', 4281: 'ready', 2026: 'archive' })[id] ?? null;
  const c = classifyBlocked(content, statusOf, '4288', () => true);
  assert.deepEqual(c.ids, ['4320']);
  assert.deepEqual(c.openIds, ['4320']);
});

// ── plan 4357 review round 1 (5fb9ff / b386e1) ───────────────────────────────────────────────

test('blockedByNamesPlan: an ARRAY is judged line by line (a numeral closing a paren opened on the previous line counts, as in the promoter)', () => {
  assert.equal(blockedByNamesPlan(['waits (cue', '4345 lands)'], isReal), true);
  // keep-the-old-case: a plain string and a condition-only array still behave
  assert.equal(blockedByNamesPlan('plan 4345 lands', isReal), true);
  assert.equal(blockedByNamesPlan(['master is red', 'still red'], isReal), false);
});

test('liveBlockedByLines: drops cleared / fully-struck lines, keeps live ones; [] when no line', () => {
  const c = (...ls) =>
    `---\nsummary: x\n---\n\n${ls.map((l) => `**Blocked-by:** ${l}`).join('\n')}\n\nBody.\n`;
  assert.deepEqual(liveBlockedByLines(c('none — 4345 landed')), []);
  assert.deepEqual(liveBlockedByLines(c('~~4345~~')), []);
  assert.deepEqual(liveBlockedByLines(c('plan 4345 lands', 'none — x')), ['plan 4345 lands']);
  assert.deepEqual(liveBlockedByLines('no line here'), []);
});

// plan 4502 S1/S3: the land spine's objective delivery fact. An archive whose land was recorded
// `delivery: not-delivered` (a 🟥 SEED-WRITE plan whose merge touched no seed path) is NOT
// shipped, even though done-worktree stamped it ✅ COMPLETED; a `delivered` archive and a LEGACY
// archive (no key at all) keep today's meaning.
const DELIVERY_ARCHIVE = (fact) =>
  `---\nsummary: 'x'\n${fact ? `delivery: ${fact}\n` : ''}---\n\n` +
  `**Status:** ✅ COMPLETED — archived 2026-10-04 (done-worktree).\n`;

test('plan 4502: isShippedArchiveContent — a not-delivered archive is not shipped; delivered and legacy are', () => {
  assert.equal(isShippedArchiveContent(DELIVERY_ARCHIVE('not-delivered')), false);
  assert.equal(isShippedArchiveContent(DELIVERY_ARCHIVE('delivered')), true);
  assert.equal(isShippedArchiveContent(DELIVERY_ARCHIVE(null)), true, 'legacy: no key = shipped');
  // the fact never upgrades an archive that lacks the COMPLETED stamp
  assert.equal(
    isShippedArchiveContent('---\ndelivery: delivered\n---\n\n**Status:** 🗄️ SUPERSEDED.\n'),
    false,
  );
});

test('plan 4502: readDeliveryFact reads only the two spine-written values; anything else is legacy (null)', () => {
  assert.equal(readDeliveryFact(DELIVERY_ARCHIVE('not-delivered')), 'not-delivered');
  assert.equal(readDeliveryFact(DELIVERY_ARCHIVE('delivered')), 'delivered');
  assert.equal(readDeliveryFact(DELIVERY_ARCHIVE(null)), null);
  assert.equal(readDeliveryFact(DELIVERY_ARCHIVE('maybe')), null);
  // a body line spelled like the key is not frontmatter
  assert.equal(readDeliveryFact('# x\n\ndelivery: not-delivered\n'), null);
  assert.equal(isUndeliveredArchiveContent(DELIVERY_ARCHIVE('not-delivered')), true);
  assert.equal(isUndeliveredArchiveContent(DELIVERY_ARCHIVE(null)), false);
  // plan 4502 review: `unverified` (the project could not establish delivery) fails closed
  assert.equal(readDeliveryFact(DELIVERY_ARCHIVE('unverified')), 'unverified');
  assert.equal(isUndeliveredArchiveContent(DELIVERY_ARCHIVE('unverified')), true);
  assert.equal(isShippedArchiveContent(DELIVERY_ARCHIVE('unverified')), false);
});

test('plan 4502: makeArchiveIsShipped / makeArchiveIsUndelivered route through the recorded fact', () => {
  const relById = new Map([
    ['3945', 'archive/3945.md'],
    ['3946', 'archive/3946.md'],
    ['3947', 'archive/3947.md'],
  ]);
  const contents = {
    'archive/3945.md': DELIVERY_ARCHIVE('not-delivered'),
    'archive/3946.md': DELIVERY_ARCHIVE('delivered'),
    'archive/3947.md': DELIVERY_ARCHIVE(null),
  };
  const isShipped = makeArchiveIsShipped(relById, (rel) => contents[rel]);
  const isUndelivered = makeArchiveIsUndelivered(relById, (rel) => contents[rel]);
  assert.deepEqual(['3945', '3946', '3947'].map(isShipped), [false, true, true]);
  assert.deepEqual(['3945', '3946', '3947', '9999'].map(isUndelivered), [
    true,
    false,
    false,
    false,
  ]);
  const throwing = makeArchiveIsUndelivered(relById, () => {
    throw new Error('ENOENT');
  });
  assert.equal(throwing('3945'), false, 'an unreadable archive never routes a dependent');
});

test('5712: release predicate clears a heartbeat blocker; omitted predicate stays strict', () => {
  const body = '**Blocked-by:** plan 1823';
  const status = corpus({ 1823: 'waiting-date' });
  assert.equal(classifyBlocked(body, status).kind, 'blocked');
  assert.equal(
    classifyBlocked(
      body,
      status,
      null,
      () => false,
      (id) => id === '1823',
    ).kind,
    'promotable',
  );
});

test('5712: blockedSince validates real calendar dates in frontmatter only', () => {
  for (const value of ['2026-11-03', '2024-02-29']) {
    assert.equal(readBlockedSince(`---\nblockedSince: ${value}\n---\n`), value);
  }
  for (const value of ['2026-02-29', '2026-11-31', '2026-13-01', '2026-1-03', '', 'tomorrow']) {
    assert.equal(readBlockedSince(`---\nblockedSince: ${value}\n---\n`), null);
  }
  assert.equal(readBlockedSince('blockedSince: 2026-11-03'), null);
});

test('5712: mirror dates start/reset only for changed emitted sets and strip with the mirror', () => {
  const initial = syncWb(mirrorPlan('plan 4313'), { today: '2026-11-03' }).content;
  assert.equal(readBlockedSince(initial), '2026-11-03');
  assert.equal(syncWb(initial, { today: '2026-11-04' }).content, initial);
  const legacy = initial.replace('blockedSince: 2026-11-03\n', '');
  assert.equal(syncWb(legacy, { today: '2026-11-04' }).content, legacy);
  const changed = syncWb(
    initial.replace('**Blocked-by:** plan 4313', '**Blocked-by:** plan 4304'),
    { today: '2026-11-05' },
  ).content;
  assert.equal(readBlockedSince(changed), '2026-11-05');
  const two = syncWb(mirrorPlan('plan 4313 and plan 4304'), { today: '2026-11-03' }).content;
  const reordered = two.replace(
    '["[[4304-FABLE-Pipe-campaign-flag]]", "[[4313-FABLE-Pipe-round2-fixes]]"]',
    '["[[4313-FABLE-Pipe-round2-fixes]]", "[[4304-FABLE-Pipe-campaign-flag]]"]',
  );
  assert.equal(readBlockedSince(syncWb(reordered, { today: '2026-11-05' }).content), '2026-11-03');
  const duplicate = initial.replace(
    'blockedSince: 2026-11-03',
    'blockedSince: 2026-11-02\nblockedSince: 2026-11-03',
  );
  const collapsed = syncWb(duplicate, { today: '2026-11-05' }).content;
  assert.equal((collapsed.match(/^blockedSince:/gm) || []).length, 1);
  assert.equal(readBlockedSince(collapsed), '2026-11-03');
  assert.equal(readBlockedSince(stripBlockedByMirror(initial)), null);
  assert.doesNotMatch(stripBlockedByMirror(initial), /^blocked(?:By|Reason|Since):/m);
  assert.doesNotMatch(
    syncWb(initial.replace('**Blocked-by:** plan 4313', '**Blocked-by:** none')).content,
    /^blocked(?:By|Reason|Since):/m,
  );
});

const heartbeatTemp = trackedMkdtempSync();
for (const fact of ['not-delivered', 'unverified']) {
  test(`5712 F3: promoter heartbeat parks waiter with ${fact} archive in waiting-operator`, () => {
    const root = heartbeatTemp(join(tmpdir(), 'heartbeat-undelivered-'));
    const git = (...args) =>
      execFileSync('git', ['-C', root, ...args], {
        encoding: 'utf8',
        env: gitRepoIsolatedEnv(),
      });
    const waiting = 'docs/superpowers/plans/waiting-blocked/5661-Coord-waiter.md';
    const operator = 'docs/superpowers/plans/waiting-operator/5661-Coord-waiter.md';
    const state = { date: '2026-11-05', mergeSha: 'abc1234', promoted: [] };
    try {
      git('init', '-q');
      for (const [rel, content] of [
        [
          waiting,
          '---\nstage: specced\nblockedBy: ["[[1823-Coord-heartbeat]]", "[[4502-Coord-archive]]"]\nblockedReason: "plans 1823 and 4502"\nblockedSince: 2026-11-03\n---\n\n> 🟩 **SEED-WRITE: NO** — fixture.\n\n> 💰 **Cost forecast:** $0 — fixture.\n\n**Status:** waiting-blocked\n\n**Blocked-by:** plans 1823 and 4502\n',
        ],
        ['docs/superpowers/plans/waiting-date/1823-Coord-heartbeat.md', '---\nheartbeat: 7\n---\n'],
        ['docs/superpowers/plans/archive/4502-Coord-archive.md', DELIVERY_ARCHIVE(fact)],
      ]) {
        mkdirSync(join(root, rel, '..'), { recursive: true });
        writeFileSync(join(root, rel), content);
      }
      git('add', '.');
      const moved = promoteWaitingBlocked(root, '1823-Coord-heartbeat.md', state, {
        heartbeat: true,
        executedPlanIds: new Set(),
      });
      assert.deepEqual(moved, [operator]);
      assert.equal(existsSync(join(root, waiting)), false);
      const parked = readFileSync(join(root, operator), 'utf8');
      assert.equal(readFrontmatterKey(parked, 'unblock'), 'decision');
      assert.match(parked, /\[axis: hold\] blocker plan 4502 archived without proof/);
      // Plan 6923: the park line names its blocker in a shape the one reader reads.
      assert.deepEqual(
        referencedBlockerIds(parked, (id) => id === '4502', '5661'),
        ['4502'],
      );
      assert.doesNotMatch(parked, /^blocked(?:By|Reason|Since):/m);
      assert.deepEqual(state.promotedToOperator, ['5661-Coord-waiter.md']);
      assert.equal(state.deliveryFactFailed, undefined);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

for (const { label, heartbeat, since, folder, promotes } of [
  {
    label: 'older wait',
    heartbeat: true,
    since: '2026-11-03',
    folder: 'waiting-date',
    promotes: true,
  },
  {
    label: 'same-day wait',
    heartbeat: true,
    since: '2026-11-05',
    folder: 'waiting-date',
    promotes: false,
  },
  {
    label: 'later wait',
    heartbeat: true,
    since: '2026-11-06',
    folder: 'waiting-date',
    promotes: false,
  },
  { label: 'undated wait', heartbeat: true, since: null, folder: 'waiting-date', promotes: false },
  { label: 'ordinary archive', heartbeat: false, since: null, folder: 'archive', promotes: true },
  {
    label: 'ordinary open blocker',
    heartbeat: false,
    since: '2026-11-03',
    folder: 'waiting-date',
    promotes: false,
  },
]) {
  test(`5712: promoter ${label}`, () => {
    const root = heartbeatTemp(join(tmpdir(), 'heartbeat-promote-'));
    const git = (...args) =>
      execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', env: gitRepoIsolatedEnv() });
    const waiting = 'docs/superpowers/plans/waiting-blocked/5661-Coord-waiter.md';
    const ready = 'docs/superpowers/plans/ready/5661-Coord-waiter.md';
    const blocker = `docs/superpowers/plans/${folder}/1823-Coord-heartbeat.md`;
    const body = `---\nstage: specced\n${since ? `blockedSince: ${since}\n` : ''}---\n\n> 🟩 **SEED-WRITE: NO** — fixture.\n\n> 💰 **Cost forecast:** $0 — fixture.\n\n**Status:** waiting-blocked\n\n**Blocked-by:** plan 1823\n`;
    try {
      git('init', '-q');
      for (const [rel, content] of [
        [waiting, body],
        [blocker, heartbeat ? '---\nheartbeat: 7\n---\n' : '**Status:** ✅ COMPLETED\n'],
      ]) {
        mkdirSync(join(root, rel, '..'), { recursive: true });
        writeFileSync(join(root, rel), content);
      }
      git('add', '.');
      const moved = promoteWaitingBlocked(
        root,
        '1823-Coord-heartbeat.md',
        { date: '2026-11-05', mergeSha: 'abc1234', promoted: [] },
        { heartbeat, executedPlanIds: new Set() },
      );
      assert.deepEqual(moved, promotes ? [ready] : []);
      if (promotes) {
        assert.equal(existsSync(join(root, waiting)), false);
        assert.equal(readBlockedSince(readFileSync(join(root, ready), 'utf8')), null);
      } else {
        assert.equal(readFileSync(join(root, waiting), 'utf8'), body);
        assert.equal(git('diff', '--name-only'), '');
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

// ── plan 6442: a blocker folded into another plan is judged by its fold target ──────────────
const SHIPPED_BODY = '**Status:** ✅ COMPLETED 2026-11-19\n';
const foldedBody = (target, status = `🗄️ FOLDED into plan ${target} on 2026-11-18`) =>
  `---\nfoldedInto: "${target}"\n---\n\n**Status:** ${status}\n`;
const NO_KEY_FOLD = '**Status:** 🗄️ SUPERSEDED by plan 6418 — tasks folded into it.\n';

function foldCorpus(files) {
  const relById = new Map();
  const contents = {};
  for (const [short, content] of Object.entries(files)) {
    const rel = short.replace(/^p\//, 'docs/superpowers/plans/');
    relById.set(rel.match(/\/(\d{3,})-/)[1], rel);
    contents[rel] = content;
  }
  return { relById, read: (rel) => contents[rel] };
}

test('6442: the foldedInto key is read quoted or bare, never from prose; hasFoldStatusLine reads the prose', () => {
  const chainOf = (body) =>
    makeFoldChainWalker(
      new Map([
        ['5997', 'docs/superpowers/plans/archive/5997-x.md'],
        ['5902', 'docs/superpowers/plans/archive/5902-y.md'],
      ]),
      (rel) => (rel.includes('5997') ? body : SHIPPED_BODY),
    )('5997').chain;
  assert.deepEqual(chainOf(foldedBody('5902')), ['5902']);
  assert.deepEqual(chainOf('---\nfoldedInto: 5902\n---\n'), ['5902']);
  assert.deepEqual(chainOf('---\nfoldedInto: soon\n---\n'), []);
  assert.deepEqual(chainOf(NO_KEY_FOLD), [], 'prose never counts as the key');
  assert.equal(hasFoldStatusLine(NO_KEY_FOLD), true);
  assert.equal(hasFoldStatusLine('**Status:** 🗄️ FOLDED into plan 5902 on 2026-11-18\n'), true);
  assert.equal(hasFoldStatusLine('**Status:** 🗄️ SUPERSEDED by plan 1900\n'), false);
  assert.equal(hasFoldStatusLine(SHIPPED_BODY), false);
  assert.equal(
    hasFoldStatusLine('**Status:** 🗄️ SUPERSEDED — its folded-in tasks were never run\n'),
    false,
    'the word alone is not a fold',
  );
  // the uppercase FOLDED token is a fold in any phrasing (the spec-sweep runbook writes one)
  assert.equal(hasFoldStatusLine('**Status:** ✅ FOLDED, not built (see archiveNote)\n'), true);
  assert.equal(hasFoldStatusLine('**Status:** 🗄️ FOLDED → 6418\n'), true);
  assert.equal(hasFoldStatusLine('**Status:** 🗄️ SUPERSEDED — folded in, not run\n'), true);
});

for (const { label, files, expect, stop, chain } of [
  {
    label: 'folded into a shipped archive → shipped',
    files: {
      'p/archive/5997-x.md': foldedBody('5902'),
      'p/archive/5902-y.md': SHIPPED_BODY,
    },
    expect: true,
    stop: 'shipped',
    chain: ['5902'],
  },
  {
    label: 'folded into an archive closed without the shipped stamp → not shipped (S3)',
    files: {
      'p/archive/5997-x.md': foldedBody('5902'),
      'p/archive/5902-y.md': '**Status:** 🗄️ SUPERSEDED by plan 1\n',
    },
    expect: false,
    stop: 'no-fold',
    chain: ['5902'],
  },
  {
    label: 'folded into an undelivered archive → not shipped (plan 4502 unchanged)',
    files: {
      'p/archive/5997-x.md': foldedBody('5902'),
      'p/archive/5902-y.md': `---\ndelivery: not-delivered\n---\n\n${SHIPPED_BODY}`,
    },
    expect: false,
    stop: 'no-fold',
    chain: ['5902'],
  },
  {
    label: 'folded into a plan still in progress → not shipped',
    files: {
      'p/archive/6406-x.md': foldedBody('6418'),
      'p/in-progress/6418-y.md': SHIPPED_BODY,
    },
    expect: false,
    stop: 'not-archived',
    chain: ['6418'],
  },
  {
    label: 'chain B → C → D, D shipped → shipped',
    files: {
      'p/archive/100-b.md': foldedBody('200'),
      'p/archive/200-c.md': foldedBody('300'),
      'p/archive/300-d.md': SHIPPED_BODY,
    },
    expect: true,
    stop: 'shipped',
    chain: ['200', '300'],
  },
  {
    label: 'cycle B → C → B → not shipped',
    files: {
      'p/archive/100-b.md': foldedBody('200'),
      'p/archive/200-c.md': foldedBody('100'),
    },
    expect: false,
    stop: 'cycle',
    chain: ['200', '100'],
  },
  {
    label: 'fold target is no tracked plan → not shipped',
    files: { 'p/archive/100-b.md': foldedBody('999') },
    expect: false,
    stop: 'unreadable',
    chain: ['999'],
  },
  {
    label: 'stamped ✅ COMPLETED by move-plan but folded into a plan in progress → not shipped',
    files: {
      'p/archive/6406-x.md': `---\nfoldedInto: "6418"\n---\n\n${SHIPPED_BODY}`,
      'p/in-progress/6418-y.md': '**Status:** 🔄 IN PROGRESS\n',
    },
    expect: false,
    stop: 'not-archived',
    chain: ['6418'],
  },
  {
    label: 'stamped ✅ COMPLETED and folded into a shipped archive → shipped',
    files: {
      'p/archive/6406-x.md': `---\nfoldedInto: "6418"\n---\n\n${SHIPPED_BODY}`,
      'p/archive/6418-y.md': SHIPPED_BODY,
    },
    expect: true,
    stop: 'shipped',
    chain: ['6418'],
  },
  {
    label: 'a malformed foldedInto value → not shipped, even when stamped',
    files: { 'p/archive/6406-x.md': `---\nfoldedInto: soon\n---\n\n${SHIPPED_BODY}` },
    expect: false,
    stop: 'malformed',
    chain: [],
  },
  {
    label: 'fold status line without the key → not shipped',
    files: { 'p/archive/100-b.md': NO_KEY_FOLD, 'p/archive/6418-c.md': SHIPPED_BODY },
    expect: false,
    stop: 'no-fold',
    chain: [],
  },
]) {
  test(`6442: makeArchiveIsShipped — ${label}`, () => {
    const { relById, read } = foldCorpus(files);
    const start = [...relById.keys()][0];
    assert.equal(makeArchiveIsShipped(relById, read)(start), expect);
    const w = makeFoldChainWalker(relById, read)(start);
    assert.equal(w.stop, stop);
    assert.deepEqual(w.chain, chain);
  });
}

test('6442: the fold walker reads each archive once across ids and the shared isShipped', () => {
  const files = {
    'p/archive/100-b.md': foldedBody('300'),
    'p/archive/200-c.md': foldedBody('300'),
    'p/archive/300-d.md': SHIPPED_BODY,
  };
  const { relById, read } = foldCorpus(files);
  const reads = [];
  const walkFold = makeFoldChainWalker(relById, (rel) => (reads.push(rel), read(rel)));
  const isShipped = makeArchiveIsShipped(relById, () => assert.fail('uses the walker'), {
    walkFold,
  });
  assert.equal(isShipped('100'), true);
  assert.equal(isShipped('200'), true);
  assert.equal(walkFold('100').shipped, true);
  assert.deepEqual(reads.sort(), [...relById.values()].sort());
});

// The land-time mover: A blocked by B, B folded into C, C lands (plan 6442 acceptance).
const foldTemp = trackedMkdtempSync();
function runFoldPromotion({ waiterBlockedBy, stage = 'specced', files, archived }) {
  const root = foldTemp(join(tmpdir(), 'fold-promote-'));
  const git = (...args) =>
    execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', env: gitRepoIsolatedEnv() });
  const waiting = 'docs/superpowers/plans/waiting-blocked/6411-Coord-waiter.md';
  const body = `---\nstage: ${stage}\n---\n\n> 🟩 **SEED-WRITE: NO** — fixture.\n\n> 💰 **Cost forecast:** $0 — fixture.\n\n**Status:** waiting-blocked\n\n**Blocked-by:** ${waiterBlockedBy}\n`;
  git('init', '-q');
  for (const [rel, content] of [[waiting, body], ...Object.entries(files)]) {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  git('add', '.');
  const state = { date: '2026-11-20', mergeSha: 'abc1234', promoted: [] };
  const moved = promoteWaitingBlocked(root, archived, state, { executedPlanIds: new Set() });
  return { root, moved, waiting, body };
}

for (const { label, stage, dest } of [
  { label: 'specced dependent → ready/', stage: 'specced', dest: 'ready' },
  { label: 'stub dependent → pending-approval/', stage: 'stub', dest: 'pending-approval' },
]) {
  test(`6442: the mover wakes a dependent of a folded blocker when the fold target lands (${label})`, () => {
    const { root, moved } = runFoldPromotion({
      waiterBlockedBy: 'plan 6406',
      stage,
      files: {
        'docs/superpowers/plans/archive/6406-Coord-folded.md': foldedBody(
          '6418',
          'SUPERSEDED by plan 6418: tasks folded into it',
        ),
        'docs/superpowers/plans/archive/6418-Coord-target.md': SHIPPED_BODY,
      },
      archived: '6418-Coord-target.md',
    });
    try {
      assert.deepEqual(moved, [`docs/superpowers/plans/${dest}/6411-Coord-waiter.md`]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test('6442: the mover follows a chain B → C → D to the plan that just landed', () => {
  const { root, moved } = runFoldPromotion({
    waiterBlockedBy: 'plan 100',
    files: {
      'docs/superpowers/plans/archive/100-Coord-b.md': foldedBody('200'),
      'docs/superpowers/plans/archive/200-Coord-c.md': foldedBody('300'),
      'docs/superpowers/plans/archive/300-Coord-d.md': SHIPPED_BODY,
    },
    archived: '300-Coord-d.md',
  });
  try {
    assert.deepEqual(moved, ['docs/superpowers/plans/ready/6411-Coord-waiter.md']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const { label, files, archived } of [
  {
    label: 'the fold target archived without the shipped stamp',
    files: {
      'docs/superpowers/plans/archive/6406-Coord-folded.md': foldedBody('6418'),
      'docs/superpowers/plans/archive/6418-Coord-target.md':
        '**Status:** 🗄️ SUPERSEDED by plan 1\n',
    },
    archived: '6418-Coord-target.md',
  },
  {
    label: 'a fold status line with no foldedInto key',
    files: {
      'docs/superpowers/plans/archive/6406-Coord-folded.md': NO_KEY_FOLD,
      'docs/superpowers/plans/archive/6418-Coord-target.md': SHIPPED_BODY,
    },
    archived: '6418-Coord-target.md',
  },
  {
    label:
      'the folded plan itself just archived, stamped ✅ COMPLETED, its target still in progress',
    files: {
      'docs/superpowers/plans/archive/6406-Coord-folded.md': `---\nfoldedInto: "6418"\n---\n\n${SHIPPED_BODY}`,
      'docs/superpowers/plans/in-progress/6418-Coord-target.md': '**Status:** 🔄 IN PROGRESS\n',
    },
    archived: '6406-Coord-folded.md',
  },
  {
    label: 'a fold cycle',
    files: {
      'docs/superpowers/plans/archive/6406-Coord-folded.md': foldedBody('6418'),
      'docs/superpowers/plans/archive/6418-Coord-target.md': foldedBody('6406'),
    },
    archived: '6418-Coord-target.md',
  },
  {
    label: 'an unrelated land',
    files: {
      'docs/superpowers/plans/archive/6406-Coord-folded.md': foldedBody('6418'),
      'docs/superpowers/plans/in-progress/6418-Coord-target.md': '**Status:** 🔄 IN PROGRESS\n',
      'docs/superpowers/plans/archive/7000-Coord-other.md': SHIPPED_BODY,
    },
    archived: '7000-Coord-other.md',
  },
]) {
  test(`6442: the mover leaves the dependent blocked — ${label}`, () => {
    const { root, moved, waiting, body } = runFoldPromotion({
      waiterBlockedBy: 'plan 6406',
      files,
      archived,
    });
    try {
      assert.deepEqual(moved, []);
      assert.equal(readFileSync(join(root, waiting), 'utf8'), body);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

// ── plan 6765: an `unblock:` tail, a quarter date and a quantity are never a wait ──────────────
test('extractor: the old 6707 line reads 4118 and 4412 (the unblock: tail is not a wait)', () => {
  assert.deepEqual(
    idsOf(
      "plan 4412 (the UK price reopen under plan 4118 R3, then the UK's first national price run on the thin chain, which reads these ten items); unblock: re-run plan 4330's census; the UK at zero closes this plan, else re-read the items still carrying",
    ),
    ['4118', '4412'],
  );
});

test('extractor: only a TOP-LEVEL unblock: cuts the line', () => {
  assert.deepEqual(idsOf('plan 4320 (see unblock: later) and plan 4500 lands'), ['4320', '4500']);
  assert.deepEqual(idsOf('plan 4320 — unblock: plan 4500 lands'), ['4320']);
  assert.deepEqual(idsOf('plan 4320 — UNBLOCK: plan 4500 lands'), ['4320']);
  assert.deepEqual(idsOf('~~plan 4501 unblock: x~~ plan 4502'), ['4502']);
});

test('extractor: a quarter date or a quantity is not a plan id', () => {
  assert.deepEqual(idsOf('plan 1763 and 2027-Q1'), ['1763']);
  assert.deepEqual(idsOf('plan 3609 and n>=600'), ['3609']);
  assert.deepEqual(idsOf('n>=600 runs, then plan 4313'), ['4313']);
  assert.deepEqual(idsOf('~$300 approved, then plan 4313'), ['4313']);
  assert.deepEqual(idsOf('plan 4313 by Q1 2027'), ['4313']);
  // review round 1 (65bee4, 4f4b49): a cued id before a quarter label stays; an inline-code unblock: never cuts.
  assert.deepEqual(idsOf('plan 2041 Q2 rerun must finish'), ['2041']);
  assert.deepEqual(idsOf('#2041 Q2 rerun'), ['2041']);
  assert.deepEqual(idsOf('plan-2041 Q2 rerun'), ['2041']);
  // review round 2 (1rh2p5d): a hyphenated quarter is a date even after a cue word.
  assert.deepEqual(idsOf('plan 4313, then the plan 2027-Q1 rerun'), ['4313']);
  assert.deepEqual(idsOf('plan 4320; `unblock:` note; plan 4321 open'), ['4320', '4321']);
});

test('extractor: parentheses and possessives still count (the PLAN_484 shape is a real wait)', () => {
  assert.deepEqual(idsOf("plan 477's WS-4 chain lane (477 promoted to ready/ 2026-06-12)"), [
    '477',
  ]);
});

// blockerSetNotes: the print-only writer note.
const NOTE_RELS = [
  'docs/superpowers/plans/waiting-blocked/6726-A-x.md',
  'docs/superpowers/plans/waiting-date/3446-B-monthly.md',
  'docs/superpowers/plans/ready/6727-C-y.md',
  'docs/superpowers/plans/waiting-blocked/6800-D-back.md',
];
const laneOf = (rel) => rel.split('/')[3];
const noteOpts = (extra = {}) => ({
  tool: 'move-plan',
  basename: '6726-A-x.md',
  planRels: NOTE_RELS,
  statusOf: laneOf,
  ...extra,
});

test('blockerSetNotes: lists the waits with lanes and a NOTE for a waiting-date/ blocker', () => {
  const out = blockerSetNotes(
    '**Blocked-by:** plans 6727 land; protects a week saved after plan 3446 refresh\n',
    noteOpts(),
  );
  assert.equal(out.length, 2);
  assert.match(
    out[0],
    /^move-plan: 6726-A-x\.md waits on 3446 \(waiting-date\), 6727 \(ready\); these are the ids/,
  );
  assert.match(
    out[1],
    /^move-plan: NOTE: blocker 3446 rests in waiting-date\/, so it reaches a land only when that lane lets it go\./,
  );
});

test('blockerSetNotes: a blocker that waits back on this plan gets a NOTE (read injected)', () => {
  const read = (rel) =>
    rel.includes('6800') ? '**Blocked-by:** plan 6726 context\n' : '**Blocked-by:** plan 6727\n';
  const out = blockerSetNotes('**Blocked-by:** plan 6800\n', noteOpts({ read }));
  assert.equal(out.length, 2);
  assert.match(out[0], /waits on 6800 \(waiting-blocked\)/);
  assert.match(out[1], /NOTE: blocker 6800 waits on this plan too/);
});

test('blockerSetNotes: no grounded id returns []; a throwing read still returns the waits-on line', () => {
  assert.deepEqual(blockerSetNotes('**Blocked-by:** master is red\n', noteOpts()), []);
  assert.deepEqual(blockerSetNotes('**Blocked-by:** plan 9999 lands\n', noteOpts()), []);
  const read = () => {
    throw new Error('boom');
  };
  const out = blockerSetNotes('**Blocked-by:** plan 6800\n', noteOpts({ read }));
  assert.equal(out.length, 1);
  assert.match(out[0], /waits on 6800 \(waiting-blocked\)/);
});

// Plan 6923: plan 6037's Blocked-by line. "35 of the 115 roster records" is a count, not a plan;
// with plans 115 and 6782 both real, only 6782 is a blocker. Two forms: the line as the plan store
// holds it today (the count in a code span) and the form the phantom was seen in (bare count).
test('referencedBlockerIds: plan 6037 line — a roster count is not plan 115 (plan 6923)', () => {
  const line =
    '**Blocked-by:** plan 6782 (UK cloud save batches of the shared-reader read) lands — 35 of the `115` roster records have no Stage 4.4 judgment yet, and ruling R1 forbids writing them';
  const statusOf = corpus({ 115: 'archive', 6782: 'waiting-blocked' });
  for (const body of [line, line.replace('`115`', '115')]) {
    assert.deepEqual(
      referencedBlockerIds(body, (id) => statusOf(id) != null),
      ['6782'],
    );
  }
});

test('plan 8053: correctDeliveryFact turns an undelivered fact into delivered once, with its record and stamps', () => {
  const record = { from: 'not-delivered', on: '2026-12-15', proof: 'report', source: 'abc' };
  const next = correctDeliveryFact(DELIVERY_ARCHIVE('not-delivered'), {
    record,
    stamps: { seedZeroSaveReport: 'output/reports/r.md' },
  });
  assert.equal(readDeliveryFact(next), 'delivered');
  assert.equal(isShippedArchiveContent(next), true);
  assert.deepEqual(readDeliveryCorrection(next), record);
  assert.match(next, /^seedZeroSaveReport: output\/reports\/r\.md$/m);
  assert.equal((next.match(/^delivery:/gm) || []).length, 1, 'one delivery key');
  assert.throws(() => correctDeliveryFact(next, { record }), /no not-delivered or unverified/);
  const unverified = correctDeliveryFact(DELIVERY_ARCHIVE('unverified'), { record });
  assert.equal(readDeliveryFact(unverified), 'delivered');
  for (const body of [DELIVERY_ARCHIVE('delivered'), DELIVERY_ARCHIVE(null)])
    assert.throws(() => correctDeliveryFact(body, { record }), /no not-delivered/);
  const damaged = DELIVERY_ARCHIVE('not-delivered').replace(
    '---\n\n',
    'deliveryCorrected: x\n---\n\n',
  );
  assert.deepEqual(readDeliveryCorrection(damaged), { unreadable: true });
  assert.throws(() => correctDeliveryFact(damaged, { record }), /already records/);
  assert.equal(readDeliveryCorrection(DELIVERY_ARCHIVE('not-delivered')), null);
});

// ── plan 8072 gap 2: a heartbeat land counts EVERY heartbeat blocker's latest tick ─────────────
// The live case: plan 7840 waits (since 2026-12-11) on 7823 (landed) and the four weekly
// heartbeats 5909–5912. 5909, 5911 and 5912 ticked 2026-12-13 while 5910's last tick was
// 2026-12-10; 5910 ticked 2026-12-17. The old predicate counted only the landing heartbeat.
const HB = '---\nheartbeat: 7\n---\n\n**Status:** 📅 WAITING-DATE\n';
const hbTemp = trackedMkdtempSync();
const WAITER_7840 = (since = '2026-12-11', line = 'plans 7823, 5909, 5910, 5911 and 5912') =>
  `---\nstage: specced\n${since ? `blockedSince: ${since}\n` : ''}---\n\n> 🟩 **SEED-WRITE: NO** — fixture.\n\n> 💰 **Cost forecast:** $0 — fixture.\n\n**Status:** waiting-blocked\n\n**Blocked-by:** ${line}\n`;
const FIVE_BLOCKERS = {
  'docs/superpowers/plans/archive/7823-Coord-parsed-seed-cache.md': SHIPPED_BODY,
  'docs/superpowers/plans/waiting-date/5909-Pipe-se-weekly.md': HB,
  'docs/superpowers/plans/waiting-date/5910-Pipe-no-weekly.md': HB,
  'docs/superpowers/plans/waiting-date/5911-Pipe-dk-weekly.md': HB,
  'docs/superpowers/plans/waiting-date/5912-Pipe-gb-weekly.md': HB,
};
function runHeartbeatLand({ waiter, files, archived, date, heartbeat = true, landedTick }) {
  const root = hbTemp(join(tmpdir(), 'hb8072-'));
  const git = (...args) =>
    execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', env: gitRepoIsolatedEnv() });
  const waiting = 'docs/superpowers/plans/waiting-blocked/7840-Coord-first-deploy-read.md';
  git('init', '-q');
  for (const [rel, content] of [[waiting, waiter], ...Object.entries(files)]) {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  git('add', '.');
  const state = { date, mergeSha: 'abc1234', promoted: [] };
  const moved = promoteWaitingBlocked(root, archived, state, {
    heartbeat,
    executedPlanIds: new Set(),
    landedTick,
  });
  return { root, moved, waiting, state };
}
const ticksOn = (map) => (id) => map[id] ?? null;

test('8072 A1: plan 7840 — the Dec 13 tick leaves 5910 open; the Dec 17 tick of 5910 releases it once', () => {
  const dec13 = runHeartbeatLand({
    waiter: WAITER_7840(),
    files: FIVE_BLOCKERS,
    archived: '5912-Pipe-gb-weekly.md',
    date: '2026-12-13',
    landedTick: ticksOn({ 5909: '2026-12-13', 5911: '2026-12-13', 5910: '2026-12-10' }),
  });
  try {
    assert.deepEqual(dec13.moved, [], '5910 last ticked before the wait began');
  } finally {
    rmSync(dec13.root, { recursive: true, force: true });
  }
  const dec17 = runHeartbeatLand({
    waiter: WAITER_7840(),
    files: FIVE_BLOCKERS,
    archived: '5910-Pipe-no-weekly.md',
    date: '2026-12-17',
    // origin/master still shows 5910's previous tick: the land's own tick is supplied by the land.
    landedTick: ticksOn({
      5909: '2026-12-13',
      5911: '2026-12-13',
      5912: '2026-12-13',
      5910: '2026-12-10',
    }),
  });
  try {
    const ready = 'docs/superpowers/plans/ready/7840-Coord-first-deploy-read.md';
    assert.deepEqual(dec17.moved, [ready]);
    assert.deepEqual(dec17.state.promoted, ['7840-Coord-first-deploy-read.md']);
    const body = readFileSync(join(dec17.root, ready), 'utf8');
    assert.match(body, /unblocked-by: 5910 @ abc1234/);
    assert.equal(readBlockedSince(body), null, 'the mirror leaves with the lane');
    // A second pass over the same tree finds nothing left to move.
    const again = promoteWaitingBlocked(dec17.root, '5910-Pipe-no-weekly.md', dec17.state, {
      heartbeat: true,
      executedPlanIds: new Set(),
      landedTick: () => '2026-12-17',
    });
    assert.deepEqual(again, []);
    assert.deepEqual(dec17.state.promoted, ['7840-Coord-first-deploy-read.md']);
  } finally {
    rmSync(dec17.root, { recursive: true, force: true });
  }
});

for (const { label, archived, heartbeat, files, ticks, promotes } of [
  {
    label: 'heartbeats ticked first, then the archive lands',
    archived: '7823-Coord-parsed-seed-cache.md',
    heartbeat: false,
    files: FIVE_BLOCKERS,
    ticks: { 5909: '2026-12-13', 5910: '2026-12-14', 5911: '2026-12-13', 5912: '2026-12-13' },
    promotes: true,
  },
  {
    label: 'the archive landed first, then the last heartbeat ticks',
    archived: '5911-Pipe-dk-weekly.md',
    heartbeat: true,
    files: FIVE_BLOCKERS,
    ticks: { 5909: '2026-12-13', 5910: '2026-12-14', 5912: '2026-12-13' },
    promotes: true,
  },
  {
    label: 'an unrelated land is not an event for this waiter',
    archived: '9999-Coord-unrelated.md',
    heartbeat: false,
    files: {
      ...FIVE_BLOCKERS,
      'docs/superpowers/plans/archive/9999-Coord-unrelated.md': SHIPPED_BODY,
    },
    ticks: { 5909: '2026-12-13', 5910: '2026-12-14', 5911: '2026-12-13', 5912: '2026-12-13' },
    promotes: false,
  },
  {
    label: 'a fold target landing wakes the waiter of its folded blocker',
    archived: '7900-Coord-fold-target.md',
    heartbeat: false,
    files: {
      ...FIVE_BLOCKERS,
      'docs/superpowers/plans/archive/7823-Coord-parsed-seed-cache.md': foldedBody('7900'),
      'docs/superpowers/plans/archive/7900-Coord-fold-target.md': SHIPPED_BODY,
    },
    ticks: { 5909: '2026-12-13', 5910: '2026-12-14', 5911: '2026-12-13', 5912: '2026-12-13' },
    promotes: true,
  },
  {
    label: 'a failed tick read never releases',
    archived: '7823-Coord-parsed-seed-cache.md',
    heartbeat: false,
    files: FIVE_BLOCKERS,
    ticks: 'throw',
    promotes: false,
  },
  {
    label: 'an invalid cadence is not a heartbeat',
    archived: '7823-Coord-parsed-seed-cache.md',
    heartbeat: false,
    files: {
      ...FIVE_BLOCKERS,
      'docs/superpowers/plans/waiting-date/5910-Pipe-no-weekly.md': '---\nheartbeat: 7d\n---\n',
    },
    ticks: { 5909: '2026-12-13', 5910: '2026-12-14', 5911: '2026-12-13', 5912: '2026-12-13' },
    promotes: false,
  },
  {
    label: 'a same-day tick does not release',
    archived: '7823-Coord-parsed-seed-cache.md',
    heartbeat: false,
    files: FIVE_BLOCKERS,
    ticks: { 5909: '2026-12-13', 5910: '2026-12-11', 5911: '2026-12-13', 5912: '2026-12-13' },
    promotes: false,
  },
]) {
  test(`8072 A1: ${label}`, () => {
    const landedTick =
      ticks === 'throw'
        ? () => {
            throw new Error('git log failed');
          }
        : ticksOn(ticks);
    const r = runHeartbeatLand({
      waiter: WAITER_7840(),
      files,
      archived,
      date: '2026-12-17',
      heartbeat,
      landedTick,
    });
    try {
      assert.deepEqual(
        r.moved,
        promotes ? ['docs/superpowers/plans/ready/7840-Coord-first-deploy-read.md'] : [],
      );
      if (!promotes) assert.equal(gitIn(r.root, 'diff', '--name-only'), '');
    } finally {
      rmSync(r.root, { recursive: true, force: true });
    }
  });
}

function gitIn(root, ...args) {
  return execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    env: gitRepoIsolatedEnv(),
  });
}

test('8072 A1: an undated wait never releases, even with every tick in hand', () => {
  const r = runHeartbeatLand({
    waiter: WAITER_7840(null),
    files: FIVE_BLOCKERS,
    archived: '5910-Pipe-no-weekly.md',
    date: '2026-12-17',
    landedTick: () => '2026-12-16',
  });
  try {
    assert.deepEqual(r.moved, []);
  } finally {
    rmSync(r.root, { recursive: true, force: true });
  }
});

test('8072 A1: a batch land releases a waiter whose last open blocker is one of its members', () => {
  // The batch close-out runs the promoter once per archived member (archiveBatchMembers).
  const files = {
    ...FIVE_BLOCKERS,
    'docs/superpowers/plans/archive/7823-Coord-parsed-seed-cache.md': SHIPPED_BODY,
    'docs/superpowers/plans/archive/7824-Coord-batch-sibling.md': SHIPPED_BODY,
  };
  const r = runHeartbeatLand({
    waiter: WAITER_7840('2026-12-11', 'plans 7823, 7824, 5909, 5910, 5911 and 5912'),
    files,
    archived: '7823-Coord-parsed-seed-cache.md',
    date: '2026-12-17',
    heartbeat: false,
    landedTick: ticksOn({
      5909: '2026-12-13',
      5910: '2026-12-14',
      5911: '2026-12-13',
      5912: '2026-12-13',
    }),
  });
  try {
    assert.deepEqual(r.moved, ['docs/superpowers/plans/ready/7840-Coord-first-deploy-read.md']);
    const second = promoteWaitingBlocked(r.root, '7824-Coord-batch-sibling.md', r.state, {
      executedPlanIds: new Set(),
      landedTick: () => '2026-12-14',
    });
    assert.deepEqual(second, [], 'the second member finds the waiter already moved');
  } finally {
    rmSync(r.root, { recursive: true, force: true });
  }
});

test('8072 A1: two wait dates share one evidence cache, each answered on its own date', () => {
  let reads = 0;
  const cache = new Map();
  const releaseFor = heartbeatReleaseFor({
    readBlockerContent: () => HB,
    landedTick: () => {
      reads += 1;
      return '2026-12-13';
    },
    tickCache: cache,
  });
  const early = releaseFor('---\nblockedSince: 2026-12-11\n---\n');
  const late = releaseFor('---\nblockedSince: 2026-12-13\n---\n');
  assert.equal(early('5909'), true);
  assert.equal(late('5909'), false, 'a same-day tick does not release the later wait');
  assert.equal(reads, 1, 'the tick is read once per blocker, never once per waiter');
  // The land's own tick counts for its id alone, even before origin/master shows it.
  const own = heartbeatReleaseFor({
    readBlockerContent: () => HB,
    landedTick: () => '2026-12-10',
    currentTick: { id: '5910', date: '2026-12-17' },
  })('---\nblockedSince: 2026-12-11\n---\n');
  assert.equal(own('5910'), true);
  assert.equal(own('5909'), false);
  // An archived blocker is never released by a tick (it is judged by its stamps).
  const archived = heartbeatReleaseFor({
    readBlockerContent: () => HB,
    statusOf: () => 'archive',
    landedTick: () => '2026-12-16',
  })('---\nblockedSince: 2026-12-11\n---\n');
  assert.equal(archived('5909'), false);
});

test('8072 A1: an undelivered archive stays a hold even when every heartbeat ticked', () => {
  const files = {
    ...FIVE_BLOCKERS,
    'docs/superpowers/plans/archive/7823-Coord-parsed-seed-cache.md':
      DELIVERY_ARCHIVE('not-delivered'),
  };
  const r = runHeartbeatLand({
    waiter: WAITER_7840(),
    files,
    archived: '5910-Pipe-no-weekly.md',
    date: '2026-12-17',
    landedTick: ticksOn({ 5909: '2026-12-13', 5911: '2026-12-13', 5912: '2026-12-13' }),
  });
  try {
    assert.deepEqual(r.moved, [
      'docs/superpowers/plans/waiting-operator/7840-Coord-first-deploy-read.md',
    ]);
  } finally {
    rmSync(r.root, { recursive: true, force: true });
  }
});

test('8072 review: a land with no readable merge sha never writes an unparseable park line', () => {
  const sha = 'b'.repeat(40);
  const files = {
    ...FIVE_BLOCKERS,
    'docs/superpowers/plans/archive/7823-Coord-parsed-seed-cache.md':
      DELIVERY_ARCHIVE('not-delivered'),
  };
  for (const [label, archive, expect] of [
    ['no land evidence: left in place', files, null],
    [
      "the undelivered blocker's own land is named",
      {
        ...files,
        'docs/superpowers/plans/archive/7823-Coord-parsed-seed-cache.md': DELIVERY_ARCHIVE(
          'not-delivered',
        ).replace('---\n', `---\nmergedSha: "${sha}"\narchivedAt: 2026-12-09\n`),
      },
      `— plan 7823 landed 2026-12-09 (\`${sha}\`)`,
    ],
  ]) {
    const root = hbTemp(join(tmpdir(), 'hb8072-null-'));
    const waiting = 'docs/superpowers/plans/waiting-blocked/7840-Coord-first-deploy-read.md';
    try {
      gitIn(root, 'init', '-q');
      for (const [rel, content] of [[waiting, WAITER_7840()], ...Object.entries(archive)]) {
        mkdirSync(join(root, rel, '..'), { recursive: true });
        writeFileSync(join(root, rel), content);
      }
      gitIn(root, 'add', '.');
      const state = { date: '2026-12-17', mergeSha: null, promoted: [] };
      const moved = promoteWaitingBlocked(root, '5910-Pipe-no-weekly.md', state, {
        heartbeat: true,
        executedPlanIds: new Set(),
        landedTick: ticksOn({ 5909: '2026-12-13', 5911: '2026-12-13', 5912: '2026-12-13' }),
      });
      if (expect === null) assert.deepEqual(moved, [], label);
      else {
        const dest = 'docs/superpowers/plans/waiting-operator/7840-Coord-first-deploy-read.md';
        assert.deepEqual(moved, [dest], label);
        const line = readFileSync(join(root, dest), 'utf8').match(/^\*\*Blocked-by:\*\*.*$/m)[0];
        assert.ok(line.endsWith(expect), line);
        assert.ok(parseUndeliveredParkLine(line), 'the correction parser reads it');
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});
