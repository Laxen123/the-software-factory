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
  readCostForecast,
  COST_BANNER_EXAMPLES,
  readPaidRunYes,
  withPaidRunYes,
  paidAiKeyLines,
  parsePaidAiKeyNames,
  parsePaidAiKeyUntil,
  readPaidAiKeyYes,
  withPaidAiKeyYes,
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

// plan 8838: the yes for paid runs is its own three fields and nothing else.
const NO_YES = { usd: null, sek: null, on: null };
const BAD_AMOUNTS = ['0', '0.0', '-5', '+5', 'NaN', 'Infinity', '33abc', '1e9', '60+', '1,000', ''];
for (const [stamp, expected] of [
  ['paidRunYesUsd: 60\npaidRunYesSek: 400\npaidRunYesOn: 2026-12-26', { usd: 60, sek: 400 }],
  ["paidRunYesUsd: '45.39'\npaidRunYesOn: 2026-12-26 # in chat", { usd: 45.39, sek: null }],
  ['paidRunYesUsd: 60', NO_YES],
  ['paidRunYesUsd: 60\npaidRunYesOn: 2026-02-30', NO_YES],
  ['paidRunYesUsd: 60\npaidRunYesOn: yesterday', NO_YES],
  ['spendYesClaude: 600\nspendYesOn: 2026-12-26', NO_YES],
  ['summary: only a forecast', NO_YES],
  ...BAD_AMOUNTS.map((bad) => [
    `paidRunYesUsd: ${bad}\npaidRunYesSek: 5\npaidRunYesOn: 2026-12-26`,
    { usd: null, sek: 5 },
  ]),
]) {
  test(`readPaidRunYes: ${JSON.stringify(stamp)}`, () => {
    const yes = readPaidRunYes(withYes('Cash $300 · Claude $400', stamp));
    assert.deepEqual(yes, { on: '2026-12-26', ...expected });
  });
}

test('withPaidRunYes replaces the old yes whole and touches nothing else', () => {
  const start = withYes('Cash $0 · Claude $150', 'spendYesClaude: 120\nspendYesOn: 2026-11-29');
  const first = withPaidRunYes(start, { usd: '60', sek: '400', on: '2026-12-01' });
  assert.deepEqual(readPaidRunYes(first), { usd: 60, sek: 400, on: '2026-12-01' });
  const second = withPaidRunYes(first, { usd: '900', on: '2026-12-26' });
  assert.deepEqual(readPaidRunYes(second), { usd: 900, sek: null, on: '2026-12-26' });
  assert.equal(second.replace(/^paidRunYes(Usd|On).*\n/gm, ''), start);
  assert.equal(
    promotionSpendHold('1-x.md', second, 100)?.text,
    'Claude $150',
    'a yes for paid runs does not release a plan',
  );
});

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
  ['Claude $1,200', { claude: { usd: 1200, over: false } }],
  [
    'Cash $1,200,Claude > $2,000',
    { cash: { usd: 1200, over: false }, claude: { usd: 2000, over: true } },
  ],
  ['[axis: money] approval', {}],
]) {
  test(`readParkedSpendFigures parses "${text}"`, async () => {
    const { readParkedSpendFigures } = await import('./plan-cost-banner.mjs');
    assert.deepEqual(readParkedSpendFigures(text), expected);
  });
}

// plan 8824: the Claude axis reads the forecast that opens it, when the line closes it there.
const readClaude = (line) => readCostForecast('900-x.md', withCost(line)).claude;
const TWO_PRICES = 'plus $1–3 per item at API prices; a week over $500 waits for a yes';
for (const [shape, claude, usd] of [
  // The forecast is closed: past costs, limits and worst cases behind it are not the forecast.
  [
    '7877',
    '~$130 to $260 at API prices, all on subscriptions (estimate): trials about $30. Under $500.',
    260,
  ],
  [
    '8771',
    '~$60 to $120 at API prices, all on subscriptions (worst case $46): one test. A shared one is $136.',
    120,
  ],
  [
    '8704',
    '~$15 to $30 at API prices. The read is $5 to $10 of it: another plan paid $683.89 for 465.',
    30,
  ],
  [
    '8737',
    '~$30 to $175. Measured before: $0.40 an item ($491 for 1,235) and $736.74 for 482.',
    175,
  ],
  ['8711', '~$60. It was $45. The sum goes from $577 to about $592, under the $1,000 allowed.', 60],
  [
    '8180',
    '~$1,875 (about $1,850 of reads, plus about $25 of steering), all on the subscription. Bill $2,460.',
    1875,
  ],
  ['8675', '~$25 to 35 (estimate): one rule and its tests.', 35],
  ['nested brackets', '~$20 (a (b $90) c $80): one change.', 20],
  ['square bracket', '~$20 [estimate, was $90]: one change. A past run was $700.', 20],
  // Not closed: a price per unit, a part of the work, or a second amount. The largest figure stays.
  ['5909', '$1–3 per item at API prices, plus small overhead. The exemption is $500 or less.', 500],
  ['7670', '~$3–10 a tick (the session). Each tick stays under the $500 line.', 500],
  ['5716', '~$5–10/tick, varying. Another run is $40.', 40],
  ['8189', `~$1–2 for a cycle with an empty roster, ${TWO_PRICES}`, 500],
  ['8745', '~$3 to $5 for the reading (20 questions), and ~$6 to $9 more only if it is built.', 9],
  ['7302', '~$80 for the build and its review. The reads are about $1,806 at API prices.', 1806],
  ['8256', '~$25-45 · other models ~$17–93 at API prices', 93],
  ['amount after a bracket', '~$30 (the build), plus $900 for the reads.', 900],
  ['amount after a square bracket', '~$30 [the build], plus $900 for the reads.', 900],
  ['unclosed bracket', '~$20 (estimate, $90 more for the reads', 90],
  ['unclosed square bracket', '~$20 [estimate, $90 more for the reads', 90],
]) {
  test(`plan 8824: Claude forecast, shape of ${shape}, reads ${usd}`, () => {
    assert.deepEqual(readClaude(`Cash $0 · Claude ${claude}`), { usd, over: false });
  });
}

test('plan 8824: a leading ceiling keeps its "more than"', () => {
  assert.deepEqual(readClaude('Cash $0 · Claude > $1,000 at API prices. Was $20.'), {
    usd: 1000,
    over: true,
  });
});

for (const [line, usd] of [
  ['Cash ~$2 (up to ~$10 if a second seat is added) · Claude ~$20 — Cash: the proof.', 10], // 5511
  ['Cash $1,200 (was $900) · Claude $0', 1200],
  ['Cash ~$2 to 4 (a proof run) · Claude $0', 4],
  ['~$2,516 of model calls. Approved so far ~$409.', 2516],
]) {
  test(`plan 8824: Cash and one-part lines keep the largest figure: ${line}`, () => {
    assert.equal(readCostForecast('900-x.md', withCost(line)).usd, usd);
  });
}

test('plan 8824: a lone label with a grouped amount is still a half-written split', () => {
  assert.equal(hasParseableCostBanner('900-x.md', withCost('Claude $1,200')), false);
});

// plan 8995: the yes for a paid AI key is read strictly; whatever cannot be read allows nothing.
const KEY_GRANT = Object.freeze({
  id: '1-00112233445566aa',
  on: '2026-12-26T09:00:00Z',
  names: ['anthropic:ANTHROPIC_API_KEY_HOME', 'openai:OPENAI_API_KEY'],
  tool: 'backend/scripts/bill-check/score.ts bills',
  source: 'the operator, typed in a terminal',
  run: `args:${'0a'.repeat(16)}`,
  until: null,
});
const PLAN_BODY =
  '---\nsummary: x\npaidRunYesUsd: 60\n---\n\npaidAiKeyYesId: prose is not a field\n';
const KEY_PLAN = withPaidAiKeyYes(PLAN_BODY, KEY_GRANT);

test('a paid AI key yes is written whole, read back, replaced and taken away', () => {
  assert.deepEqual(readPaidAiKeyYes(KEY_PLAN), { grant: KEY_GRANT, problem: null });
  const until = parsePaidAiKeyUntil('2026-12-28T18:00[Europe/Stockholm]');
  const replaced = withPaidAiKeyYes(KEY_PLAN, { ...KEY_GRANT, run: null, until });
  assert.deepEqual(readPaidAiKeyYes(replaced).grant, { ...KEY_GRANT, run: null, until });
  assert.equal(withPaidAiKeyYes(replaced, null), PLAN_BODY, 'nothing else on the plan changes');
  const crlf = PLAN_BODY.replace(/\n/g, '\r\n');
  assert.equal(withPaidAiKeyYes(withPaidAiKeyYes(crlf, KEY_GRANT), null), crlf);
  assert.deepEqual(readPaidAiKeyYes(PLAN_BODY), { grant: null, problem: null });
  assert.deepEqual(readPaidRunYes(KEY_PLAN).usd, readPaidRunYes(PLAN_BODY).usd);
});

for (const [what, from, to] of [
  ['a repeated field', 'paidAiKeyYesTool:', 'paidAiKeyYesTool: "a/b.py"\npaidAiKeyYesTool:'],
  ['an unknown field', 'paidAiKeyYesTool:', 'paidAiKeyYesNote: "x"\npaidAiKeyYesTool:'],
  ['another spelling', 'paidAiKeyYesTool:', 'PaidAIKeyYesTool: "x"\npaidAiKeyYesTool:'],
  ['an indented line', 'paidAiKeyYesTool:', '  paidAiKeyYesTool:'],
  ['a comment', '"the operator, typed in a terminal"', '"x" # said so'],
  ['no quotes', '"the operator, typed in a terminal"', 'the operator'],
  ['a missing source', /paidAiKeyYesSource.*\n/, ''],
  ['an empty source', '"the operator, typed in a terminal"', '""'],
  ['no run and no end time', /paidAiKeyYesRun.*\n/, ''],
  [
    'both a run and an end time',
    'paidAiKeyYesRun:',
    'paidAiKeyYesUntil: "2026-12-28T17:00:00Z[UTC]"\npaidAiKeyYesRun:',
  ],
  ['a day that does not exist', '2026-12-26T09', '2026-02-30T09'],
  ['a malformed id', '1-00112233445566aa', '1-xyz'],
  ['a tool that climbs out', 'backend/scripts/bill-check', '../scripts/bill-check'],
  ['an unknown vendor', 'openai:', 'acme:'],
  ['a repeated key name', 'openai:OPENAI_API_KEY', 'anthropic:ANTHROPIC_API_KEY_HOME'],
])
  test(`a paid AI key yes with ${what} is unreadable`, () => {
    const text = KEY_PLAN.replace(from, to);
    assert.notEqual(text, KEY_PLAN);
    const { grant, problem } = readPaidAiKeyYes(text);
    assert.equal(grant, null);
    assert.ok(problem);
    assert.notEqual(paidAiKeyLines(text), paidAiKeyLines(KEY_PLAN), 'a writer sees the change');
  });

test('a named end time is one moment, with its zone kept', () => {
  assert.deepEqual(parsePaidAiKeyUntil('2026-12-28T00:00[Europe/Stockholm]'), {
    text: '2026-12-27T23:00:00Z[Europe/Stockholm]',
    utc: '2026-12-27T23:00:00Z',
    zone: 'Europe/Stockholm',
  });
  assert.equal(parsePaidAiKeyUntil('2026-07-01T12:00[Asia/Kathmandu]').utc, '2026-07-01T06:15:00Z');
  for (const [text, pattern] of [
    ['2026-12-28', /zone included/],
    ['2026-12-28T00:00', /zone included/],
    ['2026-12-28T00:00[Mars/Base]', /not a time zone/],
    ['2026-02-30T00:00[Europe/Stockholm]', /not a real/],
    ['2026-03-29T02:30[Europe/Stockholm]', /does not exist/],
    ['2026-10-25T02:30[Europe/Stockholm]', /happens twice/],
    [undefined, /zone included/],
  ])
    assert.throws(() => parsePaidAiKeyUntil(text), pattern, String(text));
  assert.equal(parsePaidAiKeyNames('anthropic:sk-ant-secret'), null);
});
