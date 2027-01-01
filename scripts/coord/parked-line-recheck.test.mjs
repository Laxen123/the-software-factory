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
  recheckAllLines,
  recheckParkedLines,
  takeOutNotFiled,
} from './parked-line-recheck.mjs';

const ANCHOR1 = 'a'.repeat(40);
const CURRENT = 'c'.repeat(40);

function ledgerLine(
  slug,
  round,
  file,
  line,
  { key = `k${round}${slug.length}`, subject = '6868', kind = 'correctness', extra = '' } = {},
) {
  return (
    `- 2026-11-20 [coord] \`${slug}\` — \`${file}:${line}\`: a summary of ${slug} (CONFIRMED; kind ${kind}). ` +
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

// ── plan 8664: the monthly check over every review line (`--all`) ───────────────────────────

const LEDGER = 'docs/handoff/infra-debt.md';
const codeWith = (changes = {}) =>
  NOW_CODE.split('\n')
    .map((row, i) => changes[i + 1] ?? row)
    .join('\n');

// `harness` plus fakes for the four whole-ledger seams. The ledger is live: a publish changes what
// the next run reads. Every file's lines 8-12 changed since ANCHOR1, unless `changes` says otherwise.
function allHarness(ledgerText, over = {}) {
  const state = {
    ledger: ledgerText,
    code: NOW_CODE,
    messages: [],
    logs: [],
    errors: [],
    cites: [],
  };
  const { seams, calls } = harness(ledgerText);
  const { changes = {}, landed = () => true, histories = {}, commits = () => true, ...rest } = over;
  Object.assign(seams, {
    resolveAtFn: () => CURRENT,
    readLedgerFn: () => state.ledger,
    landedFn: (subjects) => new Set(subjects.filter(landed)),
    historiesFn: (subjects) =>
      new Map(
        subjects.map((s) => [
          s,
          histories[s] ?? [
            { round: 1, tip: ANCHOR1, fixedKeys: [] },
            { round: 2, tip: ANCHOR1, fixedKeys: [] },
          ],
        ]),
      ),
    commitsFn: (revs) => new Map(revs.map((r) => [r, commits(r) ? r.padEnd(40, '0') : null])),
    changesFn: (filesByAnchor) =>
      new Map(
        [...filesByAnchor].flatMap(([anchor, files]) =>
          files.map((f) => [`${anchor}\0${f}`, changes[f] ?? [{ a: 8, b: 5, c: 8, d: 5 }]]),
        ),
      ),
    showFn: (rev) => (rev === CURRENT ? state.code : THEN_CODE),
    citeFn: (slugs) => {
      state.cites.push(slugs);
      return new Set();
    },
    publishFn: (opts) => {
      calls.publish++;
      state.messages.push(opts.message);
      state.ledger = opts.mutate({ read: () => state.ledger })[LEDGER] ?? state.ledger;
      return { ok: true };
    },
    ...rest,
  });
  return { seams, calls, state };
}

const runAll = (h, opts = {}) =>
  recheckAllLines({
    mainDir: '/nowhere',
    today: '2027-01-05',
    log: (m) => h.state.logs.push(m),
    error: (m) => h.state.errors.push(m),
    ...h.seams,
    ...opts,
  });

const answers = (verdict, quote = '') => ({
  ok: true,
  text: JSON.stringify({ verdict, quote }),
  costUsd: 0.005,
});
const numbered = (n, opts = {}) =>
  Array.from({ length: n }, (_, i) =>
    ledgerLine(`line-${String(i).padStart(3, '0')}`, 1, 'f.mjs', 10, { key: `key${i}`, ...opts }),
  );

test('8664 each review line gets one counted outcome; what is left alone is never read and stays byte for byte', async () => {
  const alone = {
    'plan-pointer': ledgerLine('pointer', 1, 'f.mjs', 10, { extra: ' Plan: 7000.' }),
    'cause-tag': ledgerLine('caused', 1, 'f.mjs', 10, { extra: ' Cause: `a-cause` (still true).' }),
    'folded-repeat': ledgerLine('folded', 1, 'f.mjs', 10, {
      extra: ' Seen again in round 2 as `k9`: the same.',
    }),
    'plan-not-landed': ledgerLine('unlanded', 1, 'f.mjs', 10, { subject: '7777' }),
    'commit-not-here': ledgerLine('no-commit', 3, 'f.mjs', 10),
    'no-line-number': ledgerLine('no-number', 1, 'f.mjs', '?'),
    'file-gone': ledgerLine('gone', 1, 'gone.mjs', 10),
    unchanged: ledgerLine('beside', 1, 'f.mjs', 7),
    cited: ledgerLine('cited', 1, 'f.mjs', 10),
  };
  const others = [
    '- 2026-11-20 [coord] `by-hand` — a line somebody wrote by hand.',
    `- ~~${ledgerLine('struck', 1, 'f.mjs', 10).slice(2)}~~`,
  ];
  const ledger = ledgerOf(...Object.values(alone), ...others, ledgerLine('goes', 1, 'f.mjs', 10));
  const h = allHarness(ledger, {
    landed: (s) => s !== '7777',
    changes: { 'gone.mjs': 'gone' },
    citeFn: (slugs) => new Set(slugs.filter((s) => s === 'cited')),
  });

  const count = await runAll(h, { maxReads: 0 });
  assert.equal(h.calls.reader + h.calls.publish, 0);
  const { cited, ...picked } = Object.fromEntries(Object.keys(alone).map((k) => [k, 1]));
  assert.equal(cited, 1);
  assert.deepEqual(count.counts, picked);
  assert.equal(count.waiting, 2, 'the cited line is only looked up just before its read');
  assert.match(h.state.logs.join('\n'), /stand in the debt ledger: 10\n/);
  assert.match(h.state.logs.join('\n'), / 1 {2}left alone: no record that its plan has landed/);
  const printed = h.state.logs.filter((m) => /^ +\d+ {2}/.test(m)).map((m) => parseInt(m, 10));
  assert.equal(
    printed.reduce((a, b) => a + b, 0),
    10,
    'the printed counts add up',
  );

  const out = await runAll(h);
  assert.deepEqual(out.deleted, ['goes']);
  assert.deepEqual(out.counts, { ...picked, cited: 1, fixed: 1 });
  assert.equal(h.calls.reader, 1);
  assert.equal(h.state.ledger, ledgerOf(...Object.values(alone), ...others));
  assert.match(
    h.state.messages[0],
    /^docs\(infra-debt\): .*1 no longer true\n\n- goes .*now line 10/,
  );
});

test('8664 only a hunk that changed or removed the named line itself counts', async () => {
  const hunksOf = {
    'removed.mjs': [{ a: 10, b: 1, c: 9, d: 0 }],
    'added-beside.mjs': [{ a: 10, b: 0, c: 11, d: 4 }],
    'next-line.mjs': [{ a: 11, b: 1, c: 11, d: 1 }],
    'same.mjs': [],
  };
  const h = allHarness(
    ledgerOf(...Object.keys(hunksOf).map((f) => ledgerLine(f.slice(0, -4), 1, f, 10))),
    { changes: hunksOf },
  );
  const out = await runAll(h, { dry: true });
  assert.deepEqual(
    out.reads.map((r) => r.slug),
    ['removed'],
  );
  assert.equal(out.counts.unchanged, 3);
});

test('8664 a file git could not compare leaves its line and does not stop the others', async () => {
  const h = allHarness(
    ledgerOf(ledgerLine('bad', 1, 'bad.mjs', 10), ledgerLine('good', 1, 'f.mjs', 10)),
    { changes: { 'bad.mjs': new Error('bad object') } },
  );
  const out = await runAll(h);
  assert.deepEqual([out.deleted, out.counts['git-error']], [['good'], 1]);
  assert.match(h.state.errors.join('\n'), /git test of bad: bad object/);
});

test('8664 a run never reads more than --max-reads and prints the command for the rest', async () => {
  const h = allHarness(ledgerOf(...numbered(7)), { readerFn: () => answers('STILL_THERE') });
  let clock = 0;
  const readerFn = () => {
    clock += 100_000;
    return answers('STILL_THERE');
  };
  // 480 seconds: reads start at 0, 100, 200, 300 and 400, none at 500.
  const first = await runAll(h, { maxReads: 6, now: () => clock, readerFn });
  assert.deepEqual([first.read, first.waiting], [5, 2]);
  assert.match(h.state.logs.at(-1), /--all --max-reads 1$/);
  const second = await runAll(h, { maxReads: 1 });
  assert.deepEqual([second.read, second.waiting], [1, 1]);
  assert.doesNotMatch(h.state.logs.at(-1), /--all/);
  assert.match(h.state.logs.at(-1), /Nothing is left of the 1 read/);
  const third = await runAll(h, { maxReads: 5 });
  assert.deepEqual([third.read, third.waiting, third.counts['read-before']], [1, 0, 6]);
  assert.equal(h.state.logs.at(-1), 'Nothing is left to read.');
});

test('8664 the time the picking took counts too: no read starts after eight minutes', async () => {
  const h = allHarness(ledgerOf(...numbered(2)));
  let clock = 0;
  const out = await runAll(h, { now: () => clock, fetchFn: () => (clock += 480_000) });
  assert.deepEqual([out.read, out.waiting, h.calls.publish], [0, 2, 0]);
  assert.match(h.state.logs.at(-1), /--all --max-reads 200$/);
});

test('8664 still there and cannot tell each leave one mark, and the same code is not read again', async () => {
  const h = allHarness(
    ledgerOf(ledgerLine('stays', 1, 'f.mjs', 10), ledgerLine('unsure', 1, 'f.mjs', 11)),
    { readerFn: (p) => answers(p.includes('`stays`') ? 'STILL_THERE' : 'CANNOT_TELL') },
  );
  const first = await runAll(h);
  assert.deepEqual(first.marked.sort(), ['stays', 'unsure']);
  const rows = h.state.ledger.split('\n').filter((r) => r.startsWith('- '));
  assert.match(
    rows[0],
    /`stays`.*parked by the review runner\. Re-read 2027-01-05, code `[0-9a-f]{12}`: still there\.$/,
  );
  assert.match(rows[1], /Re-read 2027-01-05, code `[0-9a-f]{12}`: cannot tell\.$/);

  let shown = 0;
  const showFn = () => {
    shown++;
    return NOW_CODE;
  };
  const again = await runAll(h, { showFn });
  assert.deepEqual([again.read, again.counts['read-before'], h.calls.publish], [0, 2, 1]);
  assert.equal(shown, 1, 'two marked lines of one file read it once');
});

test('8664 a change to the named line or three lines either side makes a marked line read again', async () => {
  const start = ledgerOf(ledgerLine('x', 1, 'f.mjs', 10));
  const readerFn = () => answers('STILL_THERE');
  for (const [line, reads] of [
    [6, 0],
    [7, 1],
    [10, 1],
    [13, 1],
    [14, 0],
  ]) {
    const h = allHarness(start, { readerFn });
    await runAll(h);
    h.state.code = codeWith({ [line]: 'other code' });
    const out = await runAll(h, { today: '2027-02-01' });
    assert.equal(out.read, reads, `line ${line}`);
    assert.equal(h.state.ledger.match(/Re-read /g).length, 1, 'a new mark replaces the old one');
    assert.equal(h.state.ledger.includes('Re-read 2027-02-01'), reads === 1);
  }
  const h = allHarness(start, { readerFn });
  await runAll(h);
  h.state.code = codeWith({ 10: '    now line 10  ' });
  assert.equal((await runAll(h)).read, 0, 'indentation alone is not a change');
});

test('8664 a failed read leaves no mark; three in a row end the call and what was read is published', async () => {
  let n = 0;
  const failing = (ok) => () => {
    n++;
    return ok.includes(n) ? answers('STILL_THERE') : { ok: false, error: 'exit 1: not logged in' };
  };
  const h = allHarness(ledgerOf(...numbered(8)), { readerFn: failing([1, 4]) });
  const out = await runAll(h);
  // read 1 ok, 2 and 3 failed, 4 ok, 5 to 7 failed: the call ends, line 8 is never tried
  assert.deepEqual([out.ok, out.read, out.waiting, out.counts['read-failed']], [false, 7, 1, 5]);
  assert.equal(h.calls.publish, 1);
  assert.equal(h.state.ledger.match(/Re-read /g).length, 2);
  assert.match(h.state.errors.join('\n'), /3 reads failed in a row/);
});

test('8664 a cite check that fails mid-run ends the reads and still publishes the earlier ones', async () => {
  const h = allHarness(ledgerOf(...numbered(60)), { readerFn: () => answers('STILL_THERE') });
  const sizes = [];
  const out = await runAll(h, {
    citeFn: (slugs) => {
      sizes.push(slugs.length);
      if (sizes.length === 2) throw new Error('grep refused');
      return new Set();
    },
  });
  assert.deepEqual(sizes, [50, 10], 'fifty slugs at a time');
  assert.deepEqual([out.ok, out.read, out.marked.length, out.waiting], [false, 50, 50, 10]);
});

test('8664 the reader never sees a mark, and a line without one gives the prompt it always gave', async () => {
  const plain = ledgerLine('x', 1, 'f.mjs', 10);
  const h = allHarness(ledgerOf(plain), { readerFn: () => answers('CANNOT_TELL') });
  const prompts = [];
  const readerFn = (p) => {
    prompts.push(p);
    return answers('CANNOT_TELL');
  };
  await runAll(h, { readerFn });
  assert.match(h.state.ledger, /Re-read /);
  h.state.code = codeWith({ 9: 'other code' });
  await runAll(h, { readerFn });
  assert.equal(prompts.length, 2);
  assert.doesNotMatch(prompts[1], /Re-read/);
  for (const p of prompts) assert.equal(p.split('\n')[1], plain);
  assert.match(prompts[0], /the named line itself was changed or removed/);
  // the two other callers share the prompt
  const own = harness(h.state.ledger);
  run(own);
  assert.equal(own.calls.prompts[0].split('\n')[1], plain);
});

test('8664 lines a later review marked fixed and the others take turns, oldest first', async () => {
  const dated = (slug, date, key) =>
    ledgerLine(slug, 1, 'f.mjs', 10, { key }).replace('2026-11-20', date);
  const h = allHarness(
    ledgerOf(
      dated('other-new', '2026-12-03', 'o3'),
      dated('sure-new', '2026-12-02', 's2'),
      dated('other-b', '2026-11-01', 'o2'),
      dated('other-a', '2026-11-01', 'o1'),
      dated('sure-old', '2026-10-01', 's1'),
    ),
    { histories: { 6868: [{ round: 1, tip: ANCHOR1, fixedKeys: ['s1', 's2'] }] } },
  );
  const out = await runAll(h, { dry: true });
  assert.deepEqual(
    out.reads.map((r) => r.slug),
    ['sure-old', 'other-a', 'sure-new', 'other-b', 'other-new'],
  );
  assert.equal(h.calls.publish, 0, 'a dry run publishes nothing');
  assert.doesNotMatch(h.state.ledger, /Re-read/);
});

test('8664 a judged line somebody edited meanwhile stays as it is, also when the write is retried', async () => {
  const [a, b, c] = numbered(3);
  const h = allHarness(ledgerOf(a, b, c), {
    readerFn: (p) =>
      p.includes('`line-002`') ? answers('STILL_THERE') : answers('FIXED', 'now line 10'),
  });
  const edited = `${a} Plan: 9000.`;
  let after = null;
  const out = await runAll(h, {
    publishFn: ({ mutate }) => {
      mutate({ read: () => ledgerOf(a, b, c) }); // the attempt that lost the race
      after = mutate({ read: () => ledgerOf(edited, b, c) })[LEDGER];
      return { ok: true };
    },
  });
  assert.deepEqual([out.deleted, out.marked], [['line-001'], ['line-002']]);
  assert.equal(out.counts['edited-meanwhile'], 1);
  assert.ok(after.includes(`${edited}\n`) && !after.includes('`line-001`'));
  const failed = await runAll(h, { publishFn: () => ({ ok: false }) });
  assert.deepEqual([failed.ok, failed.deleted, failed.marked], [false, [], []]);
  assert.equal(failed.counts['publish-failed'], 3);
});

test('8664 a failure while picking never throws and reads nothing', async () => {
  const h = allHarness(ledgerOf(...numbered(1)), {
    landedFn: () => {
      throw new Error('no plans ref');
    },
  });
  const out = await runAll(h);
  assert.deepEqual([out.ok, out.read, h.calls.publish], [false, 0, 0]);
  assert.match(h.state.errors.join('\n'), /no plans ref/);
});

test('8664 main: --all takes no plan, --max-reads needs --all and a whole number', async () => {
  const quiet = { log: () => {}, error: () => {} };
  for (const argv of [
    ['--all', '6868'],
    ['6868', '--max-reads', '5'],
    ['--max-reads', '5'],
    ['--all', '--max-reads', 'ten'],
    ['--all', '--max-reads'],
    ['--all', '--at', CURRENT],
    ['--all', '--before-round', '2'],
  ])
    assert.equal(await main(argv, quiet), 2, argv.join(' '));
  const h = allHarness(ledgerOf(...numbered(3)));
  const argv = ['--all', '--dry', '--max-reads', '2', '--repo', '/nowhere'];
  assert.equal(await main(argv, { ...quiet, seams: h.seams }), 0);
  assert.deepEqual([h.calls.reader, h.calls.publish], [2, 0]);
});

test('8664 the real git reads pick the right lines in a partial clone and fetch no commit', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, writeFileSync, mkdirSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { dirname, join } = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  const root = mkdtempSync(join(tmpdir(), 'plr-all-'));
  const [origin, seed, clone] = ['origin.git', 'seed', 'clone'].map((d) => join(root, d));
  const git = (dir, ...a) =>
    execFileSync(
      'git',
      ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...a],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
  const put = (files) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(seed, path)), { recursive: true });
      writeFileSync(join(seed, path), text);
    }
    git(seed, 'add', '-A');
    git(seed, 'commit', '-qm', 'x');
    return git(seed, 'rev-parse', 'HEAD');
  };
  try {
    execFileSync('git', ['init', '-q', '--bare', '-b', 'master', origin]);
    git(origin, 'config', 'uploadpack.allowFilter', 'true');
    git(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
    execFileSync('git', ['init', '-q', '-b', 'master', seed]);
    git(seed, 'remote', 'add', 'origin', origin);
    const anchor = put({
      'a.mjs': THEN_CODE,
      'dir/å b.mjs': THEN_CODE,
      'quiet.mjs': THEN_CODE,
      'gone.mjs': THEN_CODE,
    });
    git(seed, 'checkout', '-qb', 'side');
    const lost = put({ 'a.mjs': 'on origin, not in the clone' });
    git(seed, 'push', '-q', 'origin', 'side');
    git(seed, 'checkout', '-q', 'master');
    const named = { extra: ` reviewed at \`${anchor.slice(0, 12)}\`.` };
    const by = (subject, more = {}) => ({ subject, ...more });
    const ledger = ledgerOf(
      ledgerLine('by-record', 1, 'a.mjs', 10, by('7001', { key: 'done' })),
      ledgerLine('by-name', 1, 'dir/å b.mjs', 10, by('7001', { key: 'k2', ...named })),
      ledgerLine('far', 1, 'a.mjs', 50, by('7001', { key: 'k3' })),
      ledgerLine('quiet', 1, 'quiet.mjs', 10, by('7001', { key: 'k4' })),
      ledgerLine('gone', 1, 'gone.mjs', 10, by('7001', { key: 'k5' })),
      ledgerLine('lost', 2, 'a.mjs', 10, by('7001', { key: 'k6' })),
      ledgerLine('open', 1, 'a.mjs', 10, by('7002', named)),
      ledgerLine('no-land', 1, 'a.mjs', 10, by('7003', named)),
      ledgerLine('batch', 1, 'a.mjs', 10, by('batch-x-7001', named)),
    );
    const changedCode = THEN_CODE.replace('then line 10\n', 'now line 10 å\nadded\n');
    git(seed, 'rm', '-q', 'gone.mjs');
    put({ 'a.mjs': changedCode, 'dir/å b.mjs': changedCode, [LEDGER]: ledger });
    git(seed, 'push', '-q', 'origin', 'master');

    git(seed, 'checkout', '-q', '--orphan', 'plans');
    git(seed, 'rm', '-rqf', '.');
    const plan = (statusFolder, mergedSha) =>
      JSON.stringify({ statusFolder, text: 'å', metadata: { mergedSha } });
    put({
      'records/7001.json': plan('archive', anchor),
      'records/7002.json': plan('ready'),
      'records/7003.json': plan('archive'),
    });
    git(seed, 'push', '-q', 'origin', 'plans:refs/heads/coord/plans');

    git(seed, 'checkout', '-q', '--orphan', 'reviews');
    git(seed, 'rm', '-rqf', '.');
    const review = (round, tip, fixed) =>
      JSON.stringify({
        round,
        tip,
        findings: fixed.map((key) => ({ key, summary: 'å', disposition: { type: 'fixed' } })),
      });
    put({ 'records/7001/review.json': review(1, anchor, []) });
    put({ 'records/7001/review.json': review(2, lost, ['done']) });
    git(seed, 'push', '-q', 'origin', 'reviews:refs/heads/coord/reviews');

    const url = pathToFileURL(origin).href;
    const args = [
      'clone',
      '-q',
      '--filter=blob:none',
      '--no-checkout',
      '--single-branch',
      url,
      clone,
    ];
    execFileSync('git', args, { stdio: 'ignore' });

    const logs = [];
    const prompts = [];
    const published = [];
    const out = await recheckAllLines({
      mainDir: clone,
      log: (m) => logs.push(m),
      error: (m) => logs.push(m),
      readerFn: (p) => {
        prompts.push(p);
        return answers('FIXED', 'now line 10 å');
      },
      publishFn: ({ mutate }) => {
        published.push(mutate({ read: () => ledger })[LEDGER]);
        return { ok: true };
      },
    });
    assert.equal(out.ok, true, logs.join('\n'));
    assert.deepEqual(out.deleted.sort(), ['by-name', 'by-record']);
    assert.equal(out.reads[0].slug, 'by-record', 'the record says it is fixed, so it goes first');
    assert.deepEqual(out.counts, {
      'plan-not-landed': 3,
      'commit-not-here': 1,
      'file-gone': 1,
      unchanged: 2,
      fixed: 2,
    });
    assert.match(prompts[0], /10: then line 10[\s\S]*10: now line 10 å\n11: added/);
    assert.equal(published[0].split('\n').filter((r) => r.startsWith('- ')).length, 7);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── plan 9443: the standing lines about tidying or test cost (`--not-filed`) ─────────────────

// One stored review version: per finding key the kind that gets no line, or null where a line is due.
const stored = (kinds) => ({
  round: 1,
  tip: ANCHOR1,
  fixedKeys: [],
  kindsWithoutLine: new Map(Object.entries(kinds)),
});
const tidy = (slug, opts = {}) =>
  ledgerLine(slug, 1, 'f.mjs', 10, { kind: 'cleanup', key: slug, ...opts });
const runNotFiled = (h, opts = {}) =>
  takeOutNotFiled({
    mainDir: '/nowhere',
    log: (m) => h.state.logs.push(m),
    error: (m) => h.state.errors.push(m),
    ...h.seams,
    ...opts,
  });

test('9443 --not-filed takes out tidying and test cost; every other line stays byte for byte under its own count', async () => {
  const alone = {
    'plan-pointer': tidy('pointer', { extra: ' Plan: 7000.' }),
    'cause-tag': tidy('caused', { extra: ' Cause: `a-cause` (still true).' }),
    'folded-repeat': tidy('folded', { extra: ' Seen again in round 2 as `k9`: the same.' }),
    'no-stored-finding': tidy('unknown'),
    'wrong-behaviour': tidy('tagged-wrong'),
    'plan-open': tidy('open', { subject: '7777' }),
    cited: tidy('cited'),
  };
  const others = [
    ledgerLine('real-fault', 1, 'f.mjs', 10),
    '- 2026-11-20 [coord] `by-hand` — tidying a person wrote down (CONFIRMED; kind cleanup).',
    `- ~~${tidy('struck').slice(2)}~~`,
  ];
  const goes = [
    tidy('goes'),
    tidy('goes-marked', { extra: ' Re-read 2026-12-25, code `a1b2c3d4e5f6`: still there.' }),
    tidy('slow-test', { kind: 'test-cost' }),
    tidy('of-a-batch', { subject: 'batch-x-7001' }),
  ];
  const ledger = ledgerOf(...Object.values(alone), ...others, ...goes);
  const tidying = ['pointer', 'caused', 'folded', 'cited', 'goes', 'goes-marked', 'tagged-wrong'];
  const own = Object.fromEntries(tidying.map((key) => [key, 'tidying']));
  const h = allHarness(ledger, {
    histories: {
      // The newest version says tidying, an older one says wrong behaviour: the line stays.
      6868: [stored({ ...own, 'slow-test': 'test cost' }), stored({ 'tagged-wrong': null })],
      7777: [stored({ open: 'tidying' })],
      'batch-x-7001': [stored({ 'of-a-batch': 'tidying' })],
    },
    openFn: (subjects) => new Set(subjects.filter((s) => s === '7777')),
    citeFn: (slugs) => new Set(slugs.filter((s) => s === 'cited')),
  });

  const left = Object.fromEntries(Object.keys(alone).map((k) => [k, 1]));
  const dry = await runNotFiled(h, { dry: true });
  assert.deepEqual([dry.ok, dry.total], [true, 11]);
  assert.deepEqual(dry.counts, { ...left, tidying: 3, 'test cost': 1 });
  assert.equal(h.calls.publish, 0, 'a dry run writes nothing');
  assert.equal(h.state.ledger, ledger);
  const printed = h.state.logs.filter((m) => /^ +\d+ {2}/.test(m)).map((m) => parseInt(m, 10));
  assert.equal(
    printed.reduce((a, b) => a + b, 0),
    11,
    'the printed counts add up',
  );

  const out = await runNotFiled(h);
  assert.deepEqual(out.deleted, ['goes', 'goes-marked', 'slow-test', 'of-a-batch']);
  assert.equal(h.state.ledger, ledgerOf(...Object.values(alone), ...others));
  assert.equal(h.calls.publish, 1);
  assert.match(h.state.messages[0], /^docs\(infra-debt\): .*4 .*\n[\s\S]*tidying 3, test cost 1/);
  assert.doesNotMatch(h.state.messages[0], /goes|monthly check read/, 'counts only, no slugs');

  const again = await runNotFiled(h);
  assert.deepEqual([again.ok, again.deleted, h.calls.publish], [true, [], 1]);
  assert.equal(h.calls.reader, 0, 'no reader in this mode');
});

test('9443 --not-filed: a line edited during a lost race stays; a failed check or publish takes out nothing', async () => {
  const [a, b] = [tidy('one'), tidy('two')];
  const histories = { 6868: [stored({ one: 'tidying', two: 'tidying' })] };
  const h = allHarness(ledgerOf(a, b), { histories, openFn: () => new Set() });
  const edited = `${a} Plan: 9000.`;
  let after = null;
  const out = await runNotFiled(h, {
    publishFn: ({ mutate }) => {
      mutate({ read: () => ledgerOf(a, b) }); // the attempt that lost the race
      after = mutate({ read: () => ledgerOf(edited, b) })[LEDGER];
      return { ok: true };
    },
  });
  assert.deepEqual([out.deleted, out.editedMeanwhile], [['two'], ['one']]);
  assert.equal(after, ledgerOf(edited));

  const boom = () => {
    throw new Error('boom');
  };
  for (const broken of [
    { publishFn: () => ({ ok: false }) },
    { citeFn: boom },
    { openFn: boom },
    { historiesFn: boom },
  ]) {
    const failed = await runNotFiled(h, broken);
    assert.deepEqual([failed.ok, failed.deleted], [false, []], Object.keys(broken)[0]);
  }
  assert.equal(h.state.ledger, ledgerOf(a, b));
});

test('9443 --not-filed asks for the citations 50 slugs at a time', async () => {
  const keys = Array.from({ length: 120 }, (_, i) => `n${i}`);
  const h = allHarness(ledgerOf(...keys.map((key) => tidy(key))), {
    histories: { 6868: [stored(Object.fromEntries(keys.map((key) => [key, 'tidying'])))] },
    openFn: () => new Set(),
  });
  const out = await runNotFiled(h);
  assert.deepEqual(
    h.state.cites.map((c) => c.length),
    [50, 50, 20],
  );
  assert.equal(out.deleted.length, 120);
});

test('9443 main: --not-filed stands alone', async () => {
  const quiet = { log: () => {}, error: () => {} };
  for (const extra of [
    ['6868'],
    ['--all'],
    ['--at', CURRENT],
    ['--before-round', '2'],
    ['--max-reads', '5'],
  ])
    assert.equal(await main(['--not-filed', ...extra], quiet), 2, extra.join(' '));
  const h = allHarness(ledgerOf(tidy('one')), {
    histories: { 6868: [stored({ one: 'tidying' })] },
    openFn: () => new Set(),
  });
  const argv = ['--not-filed', '--dry', '--repo', '/nowhere'];
  assert.equal(await main(argv, { ...quiet, seams: h.seams }), 0);
  assert.equal(h.calls.publish, 0);
});

test('9443 the real git reads: the stored finding, an open or unknown plan and a citation in a sister ledger decide', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, writeFileSync, mkdirSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { dirname, join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'plr-not-filed-'));
  const [origin, seed] = ['origin.git', 'seed'].map((d) => join(root, d));
  const git = (...a) =>
    execFileSync('git', ['-C', seed, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
  const put = (branch, ref, files) => {
    git('checkout', '-q', '--orphan', branch);
    git('rm', '-rqf', '--ignore-unmatch', '.');
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(seed, path)), { recursive: true });
      writeFileSync(join(seed, path), text);
    }
    git('add', '-A');
    git('commit', '-qm', 'x');
    git('push', '-q', 'origin', `${branch}:refs/heads/${ref}`);
  };
  try {
    execFileSync('git', ['init', '-q', '--bare', '-b', 'master', origin]);
    execFileSync('git', ['init', '-q', '-b', 'start', seed]);
    git('remote', 'add', 'origin', origin);
    const of7001 = ['goes', 'tagged', 'joined', 'unjudged', 'pipeline-cites', 'grammar-cites'];
    const ledger = ledgerOf(
      ...of7001.map((slug) => tidy(slug, { subject: '7001' })),
      tidy('still-open', { subject: '7002' }),
      tidy('no-record', { subject: '7003' }),
      tidy('of-a-batch', { subject: 'batch-x-7001' }),
    );
    put('master', 'master', {
      [LEDGER]: ledger,
      'docs/handoff/pipeline-debt.md': 'see `pipeline-cites`\n',
      'docs/handoff/grammar-debt.md': 'see `grammar-cites`\n',
    });
    const plan = (statusFolder) => JSON.stringify({ statusFolder, text: '' });
    put('plans', 'coord/plans', {
      'records/7001.json': plan('archive'),
      'records/7002.json': plan('in-progress'),
    });
    const f = (key, over = {}) => ({
      key,
      kind: 'cleanup',
      verdict: 'PLAUSIBLE',
      blocksLand: false,
      ...over,
    });
    const review = (...findings) => JSON.stringify({ round: 1, findings });
    put('reviews', 'coord/reviews', {
      'records/7001/review.json': review(
        f('goes', { copies: [{ angle: 'reuse' }] }),
        f('tagged', { blocksLand: true }),
        f('joined', { copies: [{ angle: 'guard-fires' }] }),
        f('unjudged', { verdict: 'UNVERIFIED' }), // must-fix, whatever its tags say
        f('pipeline-cites'),
        f('grammar-cites'),
      ),
      'records/7002/review.json': review(f('still-open')),
      'records/7003/review.json': review(f('no-record')),
      'records/batch-x-7001/review.json': review(f('of-a-batch')),
    });
    const logs = [];
    const published = [];
    const out = await takeOutNotFiled({
      mainDir: seed,
      log: (m) => logs.push(m),
      error: (m) => logs.push(m),
      publishFn: ({ mutate }) => {
        published.push(mutate({ read: () => ledger })[LEDGER]);
        return { ok: true };
      },
    });
    assert.deepEqual([out.ok, out.deleted], [true, ['goes', 'of-a-batch']], logs.join('\n'));
    assert.deepEqual(out.counts, { 'wrong-behaviour': 3, 'plan-open': 2, cited: 2, tidying: 2 });
    assert.equal(published.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
