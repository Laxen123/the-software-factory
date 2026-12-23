// scripts/coord/parked-line-recheck.test.mjs — name-pair of the genuinely new module
// scripts/coord/parked-line-recheck.mjs (plan 6868). Every case goes through the module's front
// door (recheckParkedLines, computeFoldTargets, main and the pure helpers it exports) with the
// git, model and publish seams injected; the real isolated-repo round end is in
// park-review-findings.test.mjs.
import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeFoldTargets,
  dropLines,
  hunksOverlap,
  main,
  mapLine,
  ownEarlierLines,
  parseHunks,
  parseParkedLine,
  parseReaderAnswer,
  quoteFound,
  recheckParkedLines,
} from './parked-line-recheck.mjs';

const ANCHOR1 = 'a'.repeat(40);
const CURRENT = 'c'.repeat(40);

function ledgerLine(
  slug,
  round,
  file,
  line,
  { key = `k${round}${slug.length}`, subject = '6868', extra = '' } = {},
) {
  return (
    `- 2026-11-20 [coord] \`${slug}\` — \`${file}:${line}\`: a summary of ${slug} (CONFIRMED; kind correctness). ` +
    `Fix-now failed on clause (b): parked at review round end of plan ${subject}, round ${round}; ` +
    `the owning land merges without it. Origin: plan ${subject} round-${round} finding \`${key}\`, ` +
    `parked by the review runner.${extra}`
  );
}
const ledgerOf = (...lines) => ['# Debt', '', '## Entries', '', ...lines, ''].join('\n');

const NOW_CODE = Array.from({ length: 60 }, (_, i) => `now line ${i + 1}`).join('\n');
const THEN_CODE = Array.from({ length: 60 }, (_, i) => `then line ${i + 1}`).join('\n');

// A harness: every seam is a recording fake; `over` replaces any of them.
function harness(ledgerText, over = {}) {
  const calls = { reader: 0, publish: 0, prompts: [], mutated: [] };
  const seams = {
    fetchFn: () => {},
    readLedgerFn: () => ledgerText,
    readHistoryFn: () => [
      { round: 1, tip: ANCHOR1, fixedKeys: [] },
      { round: 2, tip: CURRENT, fixedKeys: [] },
    ],
    revExistsFn: () => true,
    // Lines 8-12 of f.mjs changed between the rounds; nothing else did.
    nameStatusFn: () => new Map([['f.mjs', { status: 'M' }]]),
    hunksFn: () => [{ a: 8, b: 5, c: 8, d: 5 }],
    showFn: (rev) => (rev === ANCHOR1 ? THEN_CODE : NOW_CODE),
    readerFn: (prompt) => {
      calls.reader++;
      calls.prompts.push(prompt);
      return {
        ok: true,
        text: JSON.stringify({ verdict: 'FIXED', quote: 'now line 10' }),
        costUsd: 0.005,
      };
    },
    citeFn: () => new Set(),
    publishFn: (opts) => {
      calls.publish++;
      const out = opts.mutate({ read: () => ledgerText });
      calls.mutated.push(out);
      return { ok: true };
    },
    ...over,
  };
  return { seams, calls };
}

const run = (h, opts = {}) =>
  recheckParkedLines('6868', {
    at: CURRENT,
    beforeRound: 2,
    mainDir: '/nowhere',
    log: () => {},
    error: () => {},
    ...h.seams,
    ...opts,
  });

test('a FIXED answer with a quote found in the code now drops the line through its own publish', () => {
  const ledger = ledgerOf(
    ledgerLine('fixed-thing', 1, 'f.mjs', 10),
    ledgerLine('other', 1, 'g.mjs', 4, { subject: '9999' }),
  );
  const h = harness(ledger);
  const out = run(h);
  assert.equal(out.ok, true);
  assert.deepEqual(out.deleted, ['fixed-thing']);
  assert.equal(h.calls.reader, 1);
  assert.equal(h.calls.publish, 1);
  const after = h.calls.mutated[0]['docs/handoff/infra-debt.md'];
  assert.ok(!after.includes('`fixed-thing`'));
  assert.ok(after.includes('`other`'), "another plan's line is never touched");
  assert.match(h.calls.prompts[0], /Code then \(f\.mjs at a{12}, lines 1-40\)/);
  assert.match(h.calls.prompts[0], /Code now \(f\.mjs at c{12}/);
  assert.ok(out.costUsd > 0 && out.reads.length === 1);
});

// plan 8475: a cause tag is not a plan pointer, so a tagged line is re-checked like any other.
test('a line with a cause tag still parses, has no plan pointer and is still dropped on FIXED', () => {
  const tagged = ledgerLine('tagged-thing', 1, 'f.mjs', 10, {
    extra: ' Cause: `some-cause` (partly).',
  });
  const parsed = parseParkedLine(tagged);
  assert.equal(parsed.subject, '6868');
  assert.equal(parsed.hasPlanPointer, false);
  assert.deepEqual(run(harness(ledgerOf(tagged))).deleted, ['tagged-thing']);
});

test('code the region of which no hunk touches is never read and nothing is published', () => {
  const h = harness(ledgerOf(ledgerLine('far-away', 1, 'f.mjs', 59)), {
    hunksFn: () => [{ a: 1, b: 1, c: 1, d: 1 }],
  });
  const out = run(h);
  assert.equal(h.calls.reader, 0);
  assert.equal(h.calls.publish, 0);
  assert.deepEqual(out.left, [{ slug: 'far-away', reason: 'unchanged' }]);
});

test('a file the diff does not list is unchanged; a key a later record marked fixed is read anyway', () => {
  const ledger = ledgerOf(ledgerLine('quiet', 1, 'quiet.mjs', 5, { key: 'kk' }));
  const quiet = { nameStatusFn: () => new Map() };
  assert.equal(run(harness(ledger, quiet)).read, 0);
  const marked = harness(ledger, {
    ...quiet,
    readHistoryFn: () => [{ round: 1, tip: ANCHOR1, fixedKeys: ['kk'] }],
  });
  assert.equal(run(marked).read, 1);
});

test('a renamed file is followed and the reader is told both paths', () => {
  const h = harness(ledgerOf(ledgerLine('moved', 1, 'f.mjs', 10)), {
    nameStatusFn: () => new Map([['f.mjs', { status: 'R', to: 'g/f.mjs' }]]),
    hunksFn: () => [{ a: 9, b: 1, c: 9, d: 1 }],
    showFn: (rev, path) =>
      path === 'g/f.mjs' || rev === ANCHOR1 ? (rev === ANCHOR1 ? THEN_CODE : NOW_CODE) : null,
  });
  run(h);
  assert.match(h.calls.prompts[0], /g\/f\.mjs, renamed from f\.mjs/);
});

test('failures only print: a reader, git and publish that fail leave the ledger alone and nothing throws', () => {
  const ledger = ledgerOf(ledgerLine('x', 1, 'f.mjs', 10));
  const printed = [];
  const error = (m) => printed.push(m);
  const readerFails = run(
    harness(ledger, { readerFn: () => ({ ok: false, error: 'timed out after 60000ms' }) }),
    { error },
  );
  assert.equal(readerFails.ok, false);
  assert.deepEqual(readerFails.deleted, []);
  const gitThrows = run(
    harness(ledger, {
      fetchFn: () => {
        throw new Error('fetch refused');
      },
    }),
    { error },
  );
  assert.equal(gitThrows.ok, false);
  const diffThrows = run(
    harness(ledger, {
      nameStatusFn: () => {
        throw new Error('bad object');
      },
    }),
    { error },
  );
  assert.equal(diffThrows.ok, false);
  const publishThrows = harness(ledger, {
    publishFn: () => {
      throw new Error('push rejected');
    },
  });
  const pub = run(publishThrows, { error });
  assert.equal(pub.ok, false);
  assert.deepEqual(pub.deleted, []);
  assert.equal(printed.length >= 4, true);
  assert.match(printed.join('\n'), /fetch refused/);
  assert.match(printed.join('\n'), /push rejected/);
});

test('the quote guard: FIXED with a quote that is not in the code now counts as CANNOT_TELL', () => {
  const h = harness(ledgerOf(ledgerLine('x', 1, 'f.mjs', 10)), {
    readerFn: () => ({
      ok: true,
      text: '{"verdict":"FIXED","quote":"a line that is not there"}',
      costUsd: 0,
    }),
  });
  const out = run(h);
  assert.deepEqual(out.deleted, []);
  assert.deepEqual(out.left, [{ slug: 'x', reason: 'cannot_tell' }]);
  assert.equal(h.calls.publish, 0);
  assert.equal(
    quoteFound(
      'now line 10',
      NOW_CODE.split('\n')
        .map((l, i) => `${i + 1}: ${l}`)
        .join('\n'),
    ),
    true,
  );
  assert.equal(quoteFound('}', NOW_CODE), false, 'a short quote proves nothing');
});

test('the skips: plan pointer, cited slug, another subject, same round, deleted file and no anchor stay and are named', () => {
  const ledger = ledgerOf(
    ledgerLine('pointer', 1, 'f.mjs', 10, { extra: ' Plan: 7000.' }),
    ledgerLine('cited', 1, 'f.mjs', 10),
    ledgerLine('stranger', 1, 'f.mjs', 10, { subject: '1234' }),
    ledgerLine('this-round', 2, 'f.mjs', 10),
    ledgerLine('gone-file', 1, 'del.mjs', 3),
    ledgerLine('no-record', 3, 'f.mjs', 10),
  );
  const h = harness(ledger, {
    nameStatusFn: () =>
      new Map([
        ['f.mjs', { status: 'M' }],
        ['del.mjs', { status: 'D' }],
      ]),
    citeFn: (slugs) => new Set(slugs.filter((s) => s === 'cited')),
    // Round 3 has no record in the history, so its line has no anchor.
  });
  const out = run(h, { beforeRound: null });
  const reasons = Object.fromEntries(out.left.map((l) => [l.slug, l.reason]));
  assert.equal(reasons.pointer, 'plan-pointer');
  assert.equal(reasons.cited, 'cited');
  assert.equal(reasons['gone-file'], 'file-deleted');
  assert.equal(reasons['no-record'], 'no-anchor');
  assert.equal('stranger' in reasons, false);
  for (const kept of ['stranger', 'pointer', 'cited', 'gone-file'])
    assert.ok(
      !(h.calls.mutated[0]?.['docs/handoff/infra-debt.md'] ?? ledger).includes(`\`${kept}\``) ===
        false,
      `${kept} stays in the ledger`,
    );
  const roundEnd = run(harness(ledger), { beforeRound: 2 });
  assert.equal(roundEnd.left.find((l) => l.slug === 'this-round').reason, 'round-not-earlier');
  assert.equal(roundEnd.left.find((l) => l.slug === 'no-record').reason, 'round-not-earlier');
});

test('a line someone edited meanwhile stays: the mutate drops only the exact judged text', () => {
  const ledger = ledgerOf(ledgerLine('x', 1, 'f.mjs', 10));
  const h = harness(ledger, {
    publishFn: (opts) => {
      const out = opts.mutate({ read: () => ledger.replace('a summary', 'an edited summary') });
      assert.deepEqual(out, {});
      return { ok: true };
    },
  });
  const out = run(h);
  assert.deepEqual(out.deleted, []);
  assert.deepEqual(out.left, [{ slug: 'x', reason: 'edited-meanwhile' }]);
});

test('the time bound: no new read starts after the budget; the rest stay and are named', () => {
  const ledger = ledgerOf(
    ledgerLine('a1', 1, 'f.mjs', 10, { key: 'k1' }),
    ledgerLine('a2', 1, 'f.mjs', 11, { key: 'k2' }),
  );
  let clock = 0;
  const h = harness(ledger, {
    readerFn: () => {
      clock += 100_000;
      return { ok: true, text: '{"verdict":"STILL_THERE","quote":""}', costUsd: 0 };
    },
  });
  const out = run(h, { now: () => clock, budgetMs: 90_000 });
  assert.equal(out.read, 1);
  assert.equal(out.left.filter((l) => l.reason === 'not-reached').length, 1);
});

test('--dry reads and reports but never publishes', () => {
  const h = harness(ledgerOf(ledgerLine('x', 1, 'f.mjs', 10)));
  const logs = [];
  const out = run(h, { dry: true, log: (m) => logs.push(m) });
  assert.deepEqual(out.deleted, ['x']);
  assert.equal(h.calls.publish, 0);
  assert.match(logs.join('\n'), /would drop x/);
});

test('main: usage errors exit 2; a dry run takes its seams and exits 0', async () => {
  assert.equal(await main([], { error: () => {} }), 2);
  assert.equal(await main(['6868', '--bogus'], { error: () => {} }), 2);
  const h = harness(ledgerOf(ledgerLine('x', 1, 'f.mjs', 10)));
  const out = [];
  const code = await main(['6868-Coord-thing', '--at', CURRENT, '--dry', '--repo', '/nowhere'], {
    log: (m) => out.push(m),
    error: () => {},
    seams: h.seams,
  });
  assert.equal(code, 0);
  assert.equal(h.calls.publish, 0);
  assert.match(out.join('\n'), /read x round 1 f\.mjs:10 -> FIXED/);
});

test('fold targets require an identical original summary and exact mapped code', () => {
  const summary = "a defect in 'closedDays'";
  const standing = ledgerLine('standing', 1, 'f.mjs', 100, {
    key: 'old',
    extra: ' Seen again in round 2 as `repeat`: a nearby defect.',
  }).replace('a summary of standing', summary);
  const adjacent = ledgerLine('adjacent', 1, 'f.mjs', 101);
  const code = Array.from({ length: 200 }, (_, i) => `code ${i + 1}`).join('\n');
  const at = (finding = {}, overrides = {}) =>
    computeFoldTargets({
      mainDir: '/nowhere',
      subject: '6868',
      round: 3,
      tip: CURRENT,
      findings: [{ key: 'new', file: 'f.mjs', line: 101, summary, ...finding }],
      ledgerText: ledgerOf(standing, adjacent),
      readHistoryFn: () => [{ round: 1, tip: ANCHOR1, fixedKeys: [] }],
      revExistsFn: () => true,
      nameStatusFn: () => new Map(),
      showFn: () => code,
      ...overrides,
    });
  assert.deepEqual(at({ summary: ' a defect\n in `closedDays` ' }).get('new'), {
    date: '2026-11-20',
    slug: 'standing',
    raw: standing,
  });
  for (const finding of [
    { summary: 'a nearby defect' },
    { summary: "a defect in 'periods'" },
    { summary: "not a defect in 'closedDays'" },
    { key: 'old' },
    { line: 0 },
    { line: 131 },
    { file: 'other.mjs' },
  ])
    assert.equal(at(finding).size, 0);
  assert.equal(at({}, { subject: 'another-plan' }).size, 0);
  assert.equal(at({}, { readHistoryFn: () => [] }).size, 0);
  assert.equal(
    at(
      {},
      {
        readHistoryFn: () => [
          { round: 1, tip: ANCHOR1 },
          { round: 1, tip: CURRENT },
        ],
      },
    ).size,
    0,
    'an unstamped line needs one unambiguous historical tip',
  );
  assert.equal(at({}, { revExistsFn: (rev) => rev !== ANCHOR1 }).size, 0);
  assert.equal(at({}, { showFn: () => null }).size, 0);
  assert.equal(
    at({}, { ledgerText: ledgerOf(standing.replace('kind correctness', 'unknown')) }).size,
    0,
  );
  assert.equal(at({}, { nameStatusFn: () => new Map([['f.mjs', { status: 'D' }]]) }).size, 0);
  assert.equal(
    at(
      {},
      {
        nameStatusFn: () => new Map([['f.mjs', { status: 'M' }]]),
        hunksFn: () => [{ a: 100, b: 1, c: 100, d: 1 }],
      },
    ).size,
    0,
    'a location inside a hunk is inexact even when its text is unchanged',
  );
});

test('fold targets require a unique original summary across earlier standing lines', () => {
  const summary = 'a shared defect';
  const near = ledgerLine('near', 1, 'f.mjs', 10).replace('a summary of near', summary);
  const far = ledgerLine('far', 1, 'f.mjs', 400).replace('a summary of far', summary);
  const code = Array.from({ length: 500 }, (_, i) => `code ${i + 1}`).join('\n');
  const targets = (...lines) =>
    computeFoldTargets({
      mainDir: '/nowhere',
      subject: '6868',
      round: 2,
      tip: CURRENT,
      findings: [{ key: 'new', file: 'f.mjs', line: 12, summary }],
      ledgerText: ledgerOf(...lines),
      readHistoryFn: () => [{ round: 1, tip: ANCHOR1, fixedKeys: [] }],
      revExistsFn: () => true,
      nameStatusFn: () => new Map(),
      showFn: () => code,
    });
  assert.equal(targets(near, far).size, 0);
  assert.equal(targets(near).get('new')?.slug, 'near');
  assert.equal(targets(near, `${far} Plan: 7000.`).size, 0);
});

test('pure helpers: own lines, hunks, mapping, reader answers, line drop', () => {
  const ledger = ledgerOf(
    ledgerLine('a', 1, 'f.mjs', 10),
    ledgerLine('b', 2, 'f.mjs', '?'),
    ledgerLine('c', 1, 'g.mjs', 3, { subject: '1' }),
  );
  assert.deepEqual(
    ownEarlierLines(ledger, '6868').map((l) => l.slug),
    ['a', 'b'],
  );
  assert.equal(
    ownEarlierLines(ledger, '6868', 2).find((l) => l.slug === 'b').skip,
    'round-not-earlier',
  );
  assert.equal(ownEarlierLines(ledger, '6868')[1].line, null);
  const hunks = parseHunks('@@ -8,5 +8,7 @@\n@@ -30 +32,0 @@\n@@ -40,0 +41 @@');
  assert.deepEqual(hunks, [
    { a: 8, b: 5, c: 8, d: 7 },
    { a: 30, b: 1, c: 32, d: 0 },
    { a: 40, b: 0, c: 41, d: 1 },
  ]);
  assert.equal(hunksOverlap(hunks, 10), true);
  assert.equal(hunksOverlap([{ a: 100, b: 1, c: 100, d: 1 }], 10), false);
  assert.equal(
    hunksOverlap([{ a: 100, b: 1, c: 100, d: 1 }], null),
    true,
    'a line given as ? counts any hunk',
  );
  assert.deepEqual(mapLine(hunks, 5), { line: 5, exact: true });
  assert.deepEqual(mapLine(hunks, 20), { line: 22, exact: true });
  assert.equal(mapLine(hunks, 10).exact, false);
  assert.deepEqual(parseReaderAnswer('noise {"verdict":"fixed","quote":"a { brace"} tail'), {
    verdict: 'FIXED',
    quote: 'a { brace',
  });
  assert.deepEqual(parseReaderAnswer('FIXED, I think'), { verdict: 'CANNOT_TELL', quote: '' });
  assert.deepEqual(parseReaderAnswer('{"verdict":"MAYBE"}'), { verdict: 'CANNOT_TELL', quote: '' });
  const dropped = dropLines('x\ny\nz', ['y', 'nope']);
  assert.deepEqual([dropped.text, dropped.removed], ['x\nz', ['y']]);
});

// ── review round 1 fixes (plan 6868) ─────────────────────────────────────────────────────────

test('the quote guard: a quote that already stood in the code then cannot show the fix; a new line still does', () => {
  const unchanged = harness(ledgerOf(ledgerLine('x', 1, 'f.mjs', 10)), {
    readerFn: () => ({
      ok: true,
      text: '{"verdict":"FIXED","quote":"shared line 33"}',
      costUsd: 0,
    }),
    showFn: (rev) => {
      const base = (rev === ANCHOR1 ? THEN_CODE : NOW_CODE).split('\n');
      base[32] = 'shared line 33';
      return base.join('\n');
    },
  });
  const out = run(unchanged);
  assert.deepEqual(out.deleted, []);
  assert.deepEqual(out.left, [{ slug: 'x', reason: 'cannot_tell' }]);
  assert.equal(unchanged.calls.publish, 0);
  // the old case: the harness reader quotes `now line 10`, a line the code then never had
  assert.deepEqual(run(harness(ledgerOf(ledgerLine('x', 1, 'f.mjs', 10)))).deleted, ['x']);
});

test('the quote guard reads the whole code then, not only its excerpt: a line that stood far away cannot show the fix', () => {
  // `return far away;` sits at line 55 of the old file, outside the excerpt around line 10,
  // and at line 12 of the new file, inside the excerpt the reader sees.
  const far = harness(ledgerOf(ledgerLine('x', 1, 'f.mjs', 10)), {
    readerFn: () => ({
      ok: true,
      text: '{"verdict":"FIXED","quote":"return far away;"}',
      costUsd: 0,
    }),
    showFn: (rev) => {
      const base = (rev === ANCHOR1 ? THEN_CODE : NOW_CODE).split('\n');
      if (rev === ANCHOR1) base[54] = 'return far away;';
      else base[11] = 'return far away;';
      return base.join('\n');
    },
  });
  const out = run(far);
  assert.deepEqual(out.deleted, []);
  assert.deepEqual(out.left, [{ slug: 'x', reason: 'cannot_tell' }]);
  assert.equal(far.calls.publish, 0);
});

test('the anchor: a `reviewed at` commit on the line wins over the record history; with none, or an unknown one, the history is used', () => {
  const seen = [];
  const track = (extra = {}) =>
    harness(
      ledgerOf(
        ledgerLine('x', 1, 'f.mjs', 10, { extra: ' Seen elsewhere reviewed at `bbbbbbbbbbbb`.' }),
      ),
      {
        nameStatusFn: (anchor) => {
          seen.push(anchor);
          return new Map([['f.mjs', { status: 'M' }]]);
        },
        ...extra,
      },
    );
  run(track());
  assert.equal(seen.pop(), 'bbbbbbbbbbbb');
  run(track({ revExistsFn: (rev) => rev !== 'bbbbbbbbbbbb' }));
  assert.equal(seen.pop(), ANCHOR1, 'an unknown sha falls back to the history');
  run(
    harness(ledgerOf(ledgerLine('x', 1, 'f.mjs', 10)), {
      nameStatusFn: (anchor) => {
        seen.push(anchor);
        return new Map([['f.mjs', { status: 'M' }]]);
      },
    }),
  );
  assert.equal(seen.pop(), ANCHOR1, 'a line without the sentence uses the history');
});

test("the fold anchor: computeFoldTargets also anchors at the line's `reviewed at` commit", () => {
  const seen = [];
  const ledger = ledgerOf(
    ledgerLine('standing', 1, 'f.mjs', 100, { key: 'old', extra: ' reviewed at `bbbbbbbbbbbb`.' }),
  );
  computeFoldTargets({
    mainDir: '/nowhere',
    subject: '6868',
    round: 2,
    tip: CURRENT,
    findings: [{ key: 'new', file: 'f.mjs', line: 104, summary: 'a summary of standing' }],
    ledgerText: ledger,
    readHistoryFn: () => [{ round: 1, tip: ANCHOR1, fixedKeys: [] }],
    revExistsFn: () => true,
    showFn: () => Array(110).fill('code').join('\n'),
    nameStatusFn: (anchor) => {
      seen.push(anchor);
      return new Map();
    },
  });
  assert.deepEqual(seen, ['bbbbbbbbbbbb']);
});

test('a standing line that carries a `Seen again` sentence is never dropped, so the folded pointer holds', () => {
  const folded = ledgerLine('has-repeat', 1, 'f.mjs', 10, {
    extra: ' Seen again in round 2 as `k9`: the same defect.',
  });
  const h = harness(ledgerOf(folded));
  const out = run(h, { beforeRound: 3 });
  assert.deepEqual(out.deleted, []);
  assert.deepEqual(out.left, [{ slug: 'has-repeat', reason: 'folded-repeat' }]);
  assert.equal(h.calls.reader, 0);
  assert.equal(h.calls.publish, 0);
});

test('the fetch step also fetches the plans ref, so a newer open plan that cites a slug is seen', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, writeFileSync, mkdirSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'plr-'));
  const g = (dir, ...a) =>
    execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], {
      encoding: 'utf8',
    });
  const origin = join(root, 'origin.git');
  const seed = join(root, 'seed');
  const clone = join(root, 'clone');
  execFileSync('git', ['init', '-q', '--bare', origin]);
  execFileSync('git', ['init', '-q', '-b', 'master', seed]);
  writeFileSync(join(seed, 'a.txt'), 'a');
  g(seed, 'add', '.');
  g(seed, 'commit', '-qm', 'one');
  g(seed, 'remote', 'add', 'origin', origin);
  g(seed, 'push', '-q', 'origin', 'master', 'master:refs/heads/coord/reviews');
  g(seed, 'checkout', '-q', '--orphan', 'plans');
  g(seed, 'rm', '-rqf', '.');
  g(seed, 'commit', '-q', '--allow-empty', '-m', 'plans empty');
  g(seed, 'push', '-q', 'origin', 'plans:refs/heads/coord/plans');
  execFileSync('git', ['clone', '-q', origin, clone]);
  g(clone, 'fetch', '-q', 'origin', '+refs/heads/coord/plans:refs/remotes/origin/coord/plans');
  // a plan opens and cites the slug AFTER the clone's last plans-ref fetch
  mkdirSync(join(seed, 'records/7000'), { recursive: true });
  writeFileSync(
    join(seed, 'records/7000/plan.json'),
    JSON.stringify({ statusFolder: 'ready', body: 'see fixed-thing' }),
  );
  g(seed, 'add', '.');
  g(seed, 'commit', '-qm', 'open plan cites it');
  g(seed, 'push', '-q', 'origin', 'plans:refs/heads/coord/plans');
  const h = harness(ledgerOf(ledgerLine('fixed-thing', 1, 'f.mjs', 10)));
  const { fetchFn: _f, citeFn: _c, ...rest } = h.seams;
  const out = recheckParkedLines('6868', {
    at: CURRENT,
    beforeRound: 2,
    mainDir: clone,
    log: () => {},
    error: () => {},
    ...rest,
  });
  assert.deepEqual(out.deleted, [], 'the open plan cites the slug, so the line stays');
  assert.deepEqual(out.left, [{ slug: 'fixed-thing', reason: 'cited' }]);
});
