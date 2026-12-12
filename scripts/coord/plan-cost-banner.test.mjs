// scripts/plan-cost-banner.test.mjs — unit tests for the shared cost-banner
// predicate (plan 1260). The parsing itself is covered by queue-drain.test.mjs's
// parseCost cases; here we assert the boolean predicate + the help text the lint
// and both movers all share, so they can never disagree.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  hasParseableCostBanner,
  promotionSpendHold,
  figureOverCeiling,
  costBannerHelp,
  readyCostBannerError,
  COST_BANNER_EXAMPLES,
} from './plan-cost-banner.mjs';

const withCost = (line) =>
  `> 🟩 **SEED-WRITE: NO** — test.\n\n> 💰 **Cost forecast:** ${line}\n\n# T\n`;
const noCost = '> 🟩 **SEED-WRITE: NO** — test.\n\n# T\n';

test('hasParseableCostBanner: true for $0 / ~$2 / ~$85 / no-LLM banners', () => {
  for (const line of [
    '$0 — frontend-only; no LLM/API/scraping spend.',
    '~$2 — Google Geocoding (low-hundreds reqs, under $5).',
    '~$85 — needs a claude -p fan-out; operator-scoped.',
    'No LLM spend.',
  ]) {
    assert.equal(hasParseableCostBanner('900-x.md', withCost(line)), true, `should pass: ${line}`);
  }
});

test('hasParseableCostBanner: false for a missing banner', () => {
  assert.equal(hasParseableCostBanner('900-x.md', noCost), false);
});

test('hasParseableCostBanner: false for prose-only / TBD cost text', () => {
  assert.equal(hasParseableCostBanner('900-x.md', withCost('TBD — operator to estimate.')), false);
});

test('hasParseableCostBanner: basename is irrelevant to the cost parse (content-only)', () => {
  // A placeholder basename with no id prefix (the next-plan-id mint path) still parses cost.
  assert.equal(hasParseableCostBanner('mint.md', withCost('$0 — no LLM spend.')), true);
  assert.equal(hasParseableCostBanner('mint.md', noCost), false);
});

test('costBannerHelp: includes every example banner (the shape the fixer needs)', () => {
  const help = costBannerHelp();
  for (const ex of COST_BANNER_EXAMPLES) assert.ok(help.includes(ex), `help must show: ${ex}`);
  assert.match(help, /Cost forecast/);
});

test('readyCostBannerError: null when the banner is present, message+help when absent', () => {
  // present → null (the shared gate both movers call)
  assert.equal(readyCostBannerError('050-x.md', withCost('$0 — no LLM spend.'), 'INTRO'), null);
  // absent → the caller's intro + the shared help block (examples included)
  const msg = readyCostBannerError('050-x.md', noCost, 'INTRO-SENTENCE');
  assert.match(msg, /^INTRO-SENTENCE/);
  for (const ex of COST_BANNER_EXAMPLES) assert.ok(msg.includes(ex), `msg must show: ${ex}`);
});

// plan 4534: promotion and drain share the active-ceiling comparison.
for (const [line, ceiling, axes] of [
  ['Cash $150 · Claude $0', 100, ['cash']],
  ['Cash $0 · Claude $150', 100, ['claude']],
  ['~$150 of claude -p', 100, ['cash']],
  ['Cash > $100 · Claude $0', 100, ['cash']],
  ['Cash $100 · Claude $0', 100, null],
  ['Cash > $10 · Claude $0', 100, null],
  ['$0 — no spend', 100, null],
  ['TBD', 100, null],
  ['Cash $60 · Claude $0', 50, ['cash']],
]) {
  test(`plan 4534: promotionSpendHold ${line} against ${ceiling}`, () => {
    const hold = promotionSpendHold('900-Coord-test.md', withCost(line), ceiling);
    assert.deepEqual(hold?.axes ?? null, axes);
    if (hold) assert.match(hold.text, /\$/);
  });
}
test('plan 4534: figureOverCeiling exact and declared-over edges', () => {
  assert.equal(figureOverCeiling({ usd: 100, over: false }, 100), false);
  assert.equal(figureOverCeiling({ usd: 100, over: true }, 100), true);
  assert.equal(figureOverCeiling({ usd: 10, over: true }, 100), false);
  assert.equal(figureOverCeiling({ usd: null, over: true }, 100), false);
  assert.equal(figureOverCeiling({ usd: 40 }, 100), false);
});

const withYes = (forecast, stamp) => `---\n${stamp}\n---\n${withCost(forecast)}`;

for (const [forecast, stamp, held] of [
  ['Cash $0 · Claude ~$80-150 (test)', '150', null],
  ['Cash $0 · Claude ~$80-150 (test)', '100', 'Claude $150'],
  ['Cash $120 · Claude ~$150', '150', 'Cash $120'],
  ...['100', 'yes', "'>100'", ''].map((stamp) => [
    'Cash $0 · Claude > $100',
    stamp,
    'Claude > $100',
  ]),
  ...['100+', '120'].map((stamp) => ['Cash $0 · Claude > $100', stamp, null]),
]) {
  test(`spend yes: ${forecast} with Claude yes "${stamp}" leaves ${held}`, () => {
    const body = withYes(forecast, `spendYesClaude: ${stamp}`);
    assert.equal(promotionSpendHold('6893-test.md', body, 100)?.text ?? null, held);
  });
}

test('withSpendYes records only uncovered axes and preserves a larger yes', async () => {
  const { withSpendYes } = await import('./plan-cost-banner.mjs');
  const opts = { ceilingUsd: 100, on: '2026-11-29' };
  const starting = withYes('Cash > $100 · Claude $150', 'spendYesClaude: 200');
  const { content, stamped } = withSpendYes(starting, opts);
  assert.deepEqual(stamped, ['cash']);
  assert.match(content, /^spendYesCash: 100\+$/m);
  assert.match(content, /^spendYesClaude: 200$/m);
  assert.match(content, /^spendYesOn: 2026-11-29$/m);
  assert.deepEqual(withSpendYes(content, opts), { content, stamped: [], skipped: [] });
});

for (const [forecast, parked, expected, expectedSkipped, existing = 'summary: test'] of [
  ['Cash $0 · Claude $120', { claude: { usd: 150 } }, ['claude'], []],
  ['Cash $0 · Claude $400', { claude: { usd: 150 } }, ['claude'], []],
  ['Cash $120 · Claude $150', { claude: { usd: 150 } }, ['claude'], ['cash']],
  ['Cash $120 · Claude $0', { claude: { usd: 150 } }, [], ['cash']],
  ['Cash $120 · Claude $0', { cash: { usd: 0 } }, [], []],
  ['Cash $0 · Claude $600', { claude: { usd: 150 } }, [], [], 'spendYesClaude: 500'],
  ['Cash $0 · Claude $150', {}, [], [], 'spendYesClaude: 200'],
  ['Cash $120 · Claude $150', {}, [], ['cash', 'claude']],
  ['Cash $0 · Claude $150', undefined, ['claude'], []],
]) {
  test(`withSpendYes uses ${JSON.stringify(parked)} for ${forecast} with ${existing}`, async () => {
    const { withSpendYes } = await import('./plan-cost-banner.mjs');
    const body = withYes(forecast, existing);
    const { content, stamped, skipped } = withSpendYes(body, {
      ceilingUsd: 100,
      on: '2026-11-29',
      approved: parked,
    });
    assert.deepEqual(stamped, expected);
    assert.deepEqual(skipped, expectedSkipped);
    if (expected.length) {
      assert.match(content, /^spendYesClaude: 150$/m);
      assert.doesNotMatch(content, /^spendYesCash:/m);
    } else {
      assert.equal(content, body);
    }
  });
}

test('readParkedSpendFigures reads exact and greater-than amounts', async () => {
  const { readParkedSpendFigures } = await import('./plan-cost-banner.mjs');
  assert.deepEqual(readParkedSpendFigures('[axis: money] approval (Cash $120, Claude > $100)'), {
    cash: { usd: 120, over: false },
    claude: { usd: 100, over: true },
  });
});

for (const separator of [' · ', '; ', '\n', ' ']) {
  test(`readParkedSpendFigures separates axes joined by ${JSON.stringify(separator)}`, async () => {
    const { readParkedSpendFigures } = await import('./plan-cost-banner.mjs');
    assert.deepEqual(readParkedSpendFigures(`Cash $120${separator}Claude $150`), {
      cash: { usd: 120, over: false },
      claude: { usd: 150, over: false },
    });
  });
}

for (const [text, expected] of [
  ['(Claude $150) followed by a Claude $80 estimate', { claude: { usd: 150, over: false } }],
  ['(Claude $150) later prose $999', { claude: { usd: 150, over: false } }],
  ['Claude ($150)', { claude: { usd: 150, over: false } }],
  ['Cash (~$150)', { cash: { usd: 150, over: false } }],
  ['Claude ~$150', { claude: { usd: 150, over: false } }],
  ['Claude ≥ $150', { claude: { usd: 150, over: true } }],
  ['Claude $1,200', { claude: { usd: 1, over: false } }],
  ['[axis: money] approval', {}],
]) {
  test(`readParkedSpendFigures parses "${text}"`, async () => {
    const { readParkedSpendFigures } = await import('./plan-cost-banner.mjs');
    assert.deepEqual(readParkedSpendFigures(text), expected);
  });
}
