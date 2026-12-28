// scripts/coord/view-blocked.test.mjs — justification (writing-tests.md): the name-pair of the
// genuinely new module view-blocked.mjs (plan 6542). Plans are built in memory and go in through
// the shared loader (no store, no git), then through buildBlockedTree / renderBlockedTree / main.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyBlocked } from './blocked-by-lib.mjs';
import { loadCorpus, findStaleBlocked, heartbeatReleaseFor } from './lint-stale-blocked.mjs';
import { assertRenderableGlyphs } from './box-table.mjs';
import { buildBlockedTree, renderBlockedTree, main } from './view-blocked.mjs';

const ROOT = 'docs/superpowers/plans';

// files: { 'folder/basename.md': body }. The io reader the loader takes: list() + read().
const corpusOf = (files) => {
  const paths = Object.keys(files).map((f) => `${ROOT}/${f}`);
  const io = {
    list: () => paths,
    read: (p) => files[p.slice(ROOT.length + 1)] ?? null,
  };
  return loadCorpus({ io, landedTick: () => null });
};

const waiting = (line, { reason } = {}) =>
  `---\n${reason ? `blockedReason: "${reason}"\n` : ''}---\n\n# plan\n\n**Blocked-by:** ${line}\n`;
const archived = (extra = '') => `---\n${extra}---\n\n**Status:** ✅ COMPLETED\n`;
const live = () => '---\nsummary: x\n---\n\n# plan\n';

const render = (files, opts) => renderBlockedTree(buildBlockedTree(corpusOf(files)), opts);

const COMBINED = {
  'in-progress/100-Se-root-plan.md': live(),
  'ready/123-Se-other-ready.md': live(),
  'in-progress/222-Se-live-blocker.md': live(),
  'archive/221-Se-undelivered-blocker.md': archived('delivery: not-delivered\n'),
  'archive/200-Se-shipped-blocker.md': archived(),
  // the stored mirror says something stale; the live body line must win
  'waiting-blocked/101-Se-one.md': waiting('plan 100 lands first', { reason: 'STALE MIRROR' }),
  'waiting-blocked/102-Se-two.md': waiting('plan 101'),
  'waiting-blocked/103-Se-three.md': waiting('plan 100 and plan 102'),
  'waiting-blocked/121-Se-deep.md': waiting('plan 100'),
  'waiting-blocked/122-Se-mixed.md': waiting('plan 121 and plan 123'),
  'waiting-blocked/201-Se-cleared.md': waiting('plan 200'),
  'waiting-blocked/220-Se-tie.md': waiting('plan 221 and plan 222'),
  'waiting-blocked/300-Se-loop-a.md': waiting('plan 301'),
  'waiting-blocked/301-Se-loop-b.md': waiting('plan 300'),
  'waiting-blocked/302-Se-under-loop.md': waiting('plan 300'),
  'waiting-blocked/310-Se-no-plan.md': waiting('the operator is away until March', {
    reason: 'STALE MIRROR',
  }),
};

const printedIds = (lines) =>
  lines.map((l) => (l.match(/^[│├└─ ]*(\d{3,}) /) || [])[1]).filter(Boolean);
const waitingIds = (files) =>
  Object.keys(files)
    .filter((f) => f.startsWith('waiting-blocked/'))
    .map((f) => f.match(/\/(\d+)-/)[1]);

test('worked example: two levels, one + list, one not delivered', () => {
  const lines = render({
    'in-progress/6475-Se-prompt-round.md': live(),
    'archive/5661-Dk-merged-thing.md': archived('delivery: not-delivered\n'),
    'waiting-blocked/4407-No-national-reextract.md': waiting('plan 6475'),
    'waiting-blocked/4330-Schema-refuse-phone.md': waiting('plan 4407'),
    'waiting-blocked/5910-No-weekly-reread.md': waiting('plan 4407 and plan 5661'),
  });
  assert.deepEqual(lines, [
    'Blocked: 3 plans behind 1 open plan.',
    '',
    '6475 prompt-round  [in progress]  3 waiting',
    '└─ 4407 national-reextract',
    '   ├─ 4330 refuse-phone',
    '   └─ 5910 weekly-reread  (+ 5661 not delivered)',
  ]);
});

test('every waiting plan prints exactly once and the first-line count equals the folder count', () => {
  const lines = render(COMBINED);
  const ids = printedIds(lines);
  for (const id of waitingIds(COMBINED)) {
    assert.equal(ids.filter((x) => x === id).length, 1, `plan ${id} printed once`);
  }
  assert.match(lines[0], new RegExp(`^Blocked: ${waitingIds(COMBINED).length} plans behind `));
});

test('a deeper blocker is the parent, the shallower one shows as +', () => {
  const tree = buildBlockedTree(corpusOf(COMBINED));
  assert.equal(tree.parentOf.get('122'), '121');
  assert.ok(render(COMBINED).some((l) => /122 mixed {2}\(\+ 123\)/.test(l)));
});

test('a blocker the parent already waits on is left out of the + list', () => {
  const lines = render(COMBINED);
  const line = lines.find((l) => /\b103 three/.test(l));
  assert.ok(line);
  assert.doesNotMatch(line, /\+/);
});

test('shipped archive clears; not-delivered stays open; live beats archived on a tie', () => {
  const tree = buildBlockedTree(corpusOf(COMBINED));
  assert.deepEqual(tree.groups.ready, ['201']);
  assert.equal(tree.parentOf.get('220'), '222');
  const lines = renderBlockedTree(tree);
  assert.ok(lines.some((l) => /220 tie {2}\(\+ 221 not delivered\)/.test(l)));
});

test('an undelivered merged blocker is a root with its own label', () => {
  const lines = render({
    'archive/210-Se-undelivered.md': archived('delivery: not-delivered\n'),
    'archive/212-Se-unverified.md': archived('delivery: unverified\n'),
    'archive/213-Se-abandoned.md': '---\n---\n\n**Status:** closed\n',
    'waiting-blocked/211-Se-waiter.md': waiting('plan 210'),
    'waiting-blocked/214-Se-waiter2.md': waiting('plan 212'),
    'waiting-blocked/215-Se-waiter3.md': waiting('plan 213'),
  });
  const text = lines.join('\n');
  assert.match(text, /210 undelivered {2}\[merged, work not delivered\] {2}1 waiting/);
  assert.match(text, /212 unverified {2}\[merged, delivery not verified\] {2}1 waiting/);
  assert.match(text, /213 abandoned {2}\[closed without landing\] {2}1 waiting/);
});

test('a folded archived blocker shows as its fold target, once', () => {
  const files = {
    'archive/230-Se-folded.md': `---\nfoldedInto: "231"\n---\n\n**Status:** 🗄️ FOLDED into plan 231\n`,
    'in-progress/231-Se-target.md': live(),
    'waiting-blocked/232-Se-via-fold.md': waiting('plan 230'),
    'waiting-blocked/233-Se-both.md': waiting('plan 230 and plan 231'),
  };
  const tree = buildBlockedTree(corpusOf(files));
  assert.deepEqual(
    tree.roots.map((r) => r.id),
    ['231'],
  );
  assert.equal(tree.parentOf.get('232'), '231');
  assert.equal(tree.parentOf.get('233'), '231');
  assert.deepEqual(tree.nodes.get('233').extras, []);
});

test('a fold that ends at an id no plan claims prints "no such plan"', () => {
  const lines = render({
    'archive/240-Se-folded-away.md': `---\nfoldedInto: "999"\n---\n\n**Status:** 🗄️ FOLDED into plan 999\n`,
    'waiting-blocked/241-Se-waiter.md': waiting('plan 240'),
  });
  assert.ok(lines.some((l) => /^999 {2}\[no such plan\] {2}1 waiting$/.test(l)));
});

test('an open blocker nobody hangs under gets no root line', () => {
  const tree = buildBlockedTree(corpusOf(COMBINED));
  assert.ok(!tree.roots.some((r) => r.id === '221'));
  assert.ok(!tree.roots.some((r) => r.id === '123'));
});

test('a cycle lands in "Blocked on each other", dependents beneath, and the walk ends', () => {
  const lines = render(COMBINED);
  const at = lines.indexOf('Blocked on each other:');
  assert.ok(at > 0);
  const rest = lines.slice(at).join('\n');
  assert.match(rest, /300 loop-a {2}\(waiting on 301\)/);
  assert.match(rest, /301 loop-b {2}\(waiting on 300\)/);
  assert.match(rest, /302 under-loop/);
});

test('a Blocked-by line with no plan id lands in its own group with the live reason', () => {
  const lines = render(COMBINED);
  const at = lines.indexOf('Waiting on something that is not a plan:');
  assert.ok(at > 0);
  assert.equal(lines[at + 1], '310 no-plan');
  assert.equal(lines[at + 2], '   reason: the operator is away until March');
});

test('"Nothing left blocking" holds exactly the plans findStaleBlocked reports', () => {
  const corpus = corpusOf(COMBINED);
  const stale = findStaleBlocked(corpus.entries, corpus.statusOf, corpus.isShipped, corpus)
    .map((f) => f.id)
    .sort();
  const tree = buildBlockedTree(corpus);
  assert.deepEqual([...tree.groups.ready].sort(), stale);
  assert.ok(stale.length > 0, 'non-vacuous');
  const lines = renderBlockedTree(tree);
  assert.ok(lines.includes('Nothing left blocking:'));
  assert.ok(lines.some((l) => l.includes('node scripts/move-plan.mjs 201 ready')));
});

test('parent + + list + what the parent already waits on covers the open blockers', () => {
  const corpus = corpusOf(COMBINED);
  const releaseFor = heartbeatReleaseFor(corpus);
  const tree = buildBlockedTree(corpus);
  const closure = (id, acc = new Set()) => {
    for (const w of tree.nodes.get(id)?.waitsOn ?? []) {
      if (!acc.has(w.id)) {
        acc.add(w.id);
        closure(w.id, acc);
      }
    }
    return acc;
  };
  let hung = 0;
  for (const e of corpus.entries) {
    const id = e.basename.match(/^(\d+)/)[1];
    const parent = tree.parentOf.get(id);
    if (!parent) continue;
    hung += 1;
    const c = classifyBlocked(
      e.content,
      corpus.statusOf,
      id,
      corpus.isShipped,
      releaseFor(e.content),
    );
    const covered = new Set([
      parent,
      ...tree.nodes.get(id).extras.map((x) => x.id),
      ...closure(parent),
    ]);
    for (const open of c.openIds) assert.ok(covered.has(open), `${id} covers ${open}`);
  }
  assert.ok(hung > 0, 'non-vacuous');
});

test('single-plan view: mid-chain plan, a root, an unrelated id', () => {
  const tree = buildBlockedTree(corpusOf(COMBINED));
  assert.deepEqual(renderBlockedTree(tree, { onlyId: '102' }), [
    '100 root-plan  [in progress]  5 waiting',
    '└─ 101 one',
    '   └─ 102 two',
    '      └─ 103 three',
  ]);
  const rootView = renderBlockedTree(tree, { onlyId: '100' });
  assert.equal(rootView[0], '100 root-plan  [in progress]  5 waiting');
  assert.ok(rootView.some((l) => l.includes('121 deep')));
  assert.deepEqual(renderBlockedTree(tree, { onlyId: '4242' }), [
    'Plan 4242 is not blocked and blocks nothing.',
  ]);
});

test('--reasons prints the live Blocked-by text, never the stale stored mirror', () => {
  const plain = render(COMBINED);
  const withReasons = render(COMBINED, { reasons: true });
  assert.ok(!plain.some((l) => l.includes('reason:') && !l.startsWith('   reason: the operator')));
  const at = withReasons.findIndex((l) => /101 one/.test(l));
  assert.match(withReasons[at + 1], /reason: plan 100 lands first/);
  assert.ok(!withReasons.join('\n').includes('STALE MIRROR'));
});

test('an empty folder prints "Nothing is blocked." and singular wording', () => {
  assert.deepEqual(render({ 'ready/100-Se-x.md': live() }), ['Nothing is blocked.']);
  const one = render({
    'ready/100-Se-x.md': live(),
    'waiting-blocked/101-Se-y.md': waiting('plan 100'),
  });
  assert.equal(one[0], 'Blocked: 1 plan behind 1 open plan.');
});

test('main returns 2 and prints no tree when the loader throws or an argument is bad', () => {
  const out = [];
  const err = [];
  const deps = { print: (l) => out.push(l), printErr: (l) => err.push(l) };
  assert.equal(
    main([], {
      ...deps,
      load: () => {
        throw new Error('store unreadable');
      },
    }),
    2,
  );
  assert.deepEqual(out, []);
  assert.match(err[0], /store unreadable/);
  assert.equal(main(['--bogus'], { ...deps, load: () => corpusOf({}) }), 2);
  assert.deepEqual(out, []);
});

test('main prints the tree and exits 0', () => {
  const out = [];
  const code = main(['--reasons'], { load: () => corpusOf(COMBINED), print: (l) => out.push(l) });
  assert.equal(code, 0);
  assert.match(out[0], /^Blocked: /);
});

test('single-plan view of an id that only shows in a + list prints the plans that list it', () => {
  const tree = buildBlockedTree(corpusOf(COMBINED));
  const lines = renderBlockedTree(tree, { onlyId: '123' });
  assert.match(lines[0], /^123 other-ready {2}\[ready, not started\] {2}1 waiting$/);
  assert.ok(lines.some((l) => /122 mixed {2}\(waiting on 121, 123\)/.test(l)));
  const undelivered = renderBlockedTree(tree, { onlyId: '221' });
  assert.match(undelivered[0], /^221 undelivered-blocker {2}\[merged, work not delivered\]/);
  assert.ok(undelivered.some((l) => /220 tie/.test(l)));
});

test('a blocker whose fold chain ends at the waiting plan itself is a cycle of one', () => {
  const files = {
    'archive/400-Se-folded-back.md': `---\nfoldedInto: "401"\n---\n\n**Status:** FOLDED into plan 401\n`,
    'waiting-blocked/401-Se-self.md': waiting('plan 400'),
  };
  const lines = render(files);
  const at = lines.indexOf('Blocked on each other:');
  assert.ok(at > 0);
  assert.equal(lines[at + 1], '401 self  (waiting on 401)');
  assert.equal(printedIds(lines).filter((x) => x === '401').length, 1);
});

test('an unverified blocker in a + list reads "not verified"', () => {
  const lines = render({
    'in-progress/500-Se-live.md': live(),
    'archive/501-Se-unverified.md': archived('delivery: unverified\n'),
    'waiting-blocked/502-Se-waiter.md': waiting('plan 500 and plan 501'),
  });
  assert.ok(lines.some((l) => /502 waiter {2}\(\+ 501 not verified\)/.test(l)));
});

test('single-plan view of a "Nothing left blocking" plan matches the full tree header', () => {
  const tree = buildBlockedTree(corpusOf(COMBINED));
  const full = renderBlockedTree(tree);
  const header = full.find((l) => /^201 cleared/.test(l));
  assert.ok(header && header.includes('node scripts/move-plan.mjs 201 ready'));
  assert.deepEqual(renderBlockedTree(tree, { onlyId: '201' }), [header]);
  const loop = full.find((l) => /^300 loop-a/.test(l));
  assert.equal(renderBlockedTree(tree, { onlyId: '300' })[0], loop);
});

test('a self-fold plan is not its own waiter in the single-plan view', () => {
  const lines = render(
    {
      'archive/400-Se-folded-back.md': `---\nfoldedInto: "401"\n---\n\n**Status:** FOLDED into plan 401\n`,
      'waiting-blocked/401-Se-self.md': waiting('plan 400'),
    },
    { onlyId: '401' },
  );
  assert.equal(printedIds(lines).filter((x) => x === '401').length, 1);
  assert.ok(!lines.includes('Also waited on by:'));
});

test('single-plan view of a + only blocker prints each waiting plan once', () => {
  const lines = render(
    {
      'in-progress/800-Se-first.md': live(),
      'in-progress/900-Se-live.md': live(),
      'waiting-blocked/101-Se-a.md': waiting('plan 800 and plan 900'),
      'waiting-blocked/102-Se-b.md': waiting('plan 101 and plan 900'),
    },
    { onlyId: '900' },
  );
  const ids = printedIds(lines);
  assert.match(lines[0], /^900 live {2}\[in progress\]/);
  assert.equal(ids.filter((x) => x === '102').length, 1);
  assert.equal(ids.filter((x) => x === '101').length, 1);
});

test('rendered output passes the glyph check', () => {
  for (const opts of [{}, { reasons: true }, { onlyId: '102' }]) {
    assertRenderableGlyphs(render(COMBINED, opts).join('\n'));
  }
});

test('a draft blocker is still being discussed', () => {
  assert.match(
    render({
      'drafts/201-Se-start.md': live(),
      'waiting-blocked/202-Se-end.md': waiting('plan 201'),
    }).join('\n'),
    /still being discussed/,
  );
});
