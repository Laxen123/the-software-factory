// scripts/coord/epic-file.test.mjs — plan 6858 task 1. New file: epic-file.mjs is a new module
// with no existing test file to fold into. Front door only: parseEpicFile and listEpicFiles
// as callers import them; every fixture is hand-built text.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EPIC_FOLDER, parseEpicFile, listEpicFiles } from './epic-file.mjs';

import { CORPUS } from './assert-doc-pointers.mjs';
import { classifyAllowlist, movedDocFolder } from './main-checkout-allowlist.mjs';

const FRONT = (over = {}) => {
  const base = {
    epic: 'sample-epic',
    title: 'A sample epic',
    summary: 'One line.',
    status: 'open',
    opened: '2026-11-28',
    ...over,
  };
  return `---\n${Object.entries(base)
    .filter(([, v]) => v !== null)
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n')}\n---\n`;
};
const STEPS = '1 | First step | -\n2 | Second step | 1\n3 | Proof | 1, 2';
const BODY = (steps = STEPS, { goal = true, done = true, order = true } = {}) =>
  [
    '',
    '# Sample',
    '',
    goal ? '## Goal\n\nDo the thing.\n' : '',
    done ? '## Done when\n\n- It is done.\n' : '',
    order ? `## Order of work\n\n\`\`\`steps\n${steps}\n\`\`\`\n` : '',
    '## Log\n\n- 2026-11-28: opened.\n',
  ].join('\n');
const GOOD = FRONT() + BODY();
const kinds = (text, basename = 'sample-epic.md') =>
  parseEpicFile(text, { basename }).problems.map((p) => p.kind);

test('a well-formed file parses to its steps, the last being the proof step', () => {
  const r = parseEpicFile(GOOD, { basename: 'sample-epic.md' });
  assert.deepEqual(r.problems, []);
  assert.equal(r.slug, 'sample-epic');
  assert.equal(r.frontmatter.title, 'A sample epic');
  assert.equal(r.frontmatter.status, 'open');
  assert.deepEqual(r.steps, [
    { n: 1, name: 'First step', needs: [] },
    { n: 2, name: 'Second step', needs: [1] },
    { n: 3, name: 'Proof', needs: [1, 2] },
  ]);
  assert.equal(r.steps.at(-1).name, 'Proof');
  assert.match(r.sections.goal, /Do the thing/);
  assert.match(r.sections.log, /opened/);
});

test('a CRLF file and an optional market key parse clean', () => {
  const r = parseEpicFile((FRONT() + BODY()).replace(/\n/g, '\r\n'), {
    basename: 'sample-epic.md',
  });
  assert.deepEqual(r.problems, []);
  assert.equal(r.steps.length, 3);
  const withMarket = FRONT().replace('---\n', '---\nmarket: all\n');
  assert.deepEqual(kinds(withMarket + BODY()), []);
});

test('exactly the four statuses are accepted; any other value is a bad-status problem', () => {
  for (const status of ['open', 'parked', 'done', 'closed-not-done'])
    assert.deepEqual(kinds(FRONT({ status }) + BODY()), []);
  for (const status of ['draft', 'closed', 'Open', 'in-progress'])
    assert.deepEqual(kinds(FRONT({ status }) + BODY()), ['bad-status']);
});

// One fixture per named problem kind, each yielding exactly that problem.
const CASES = [
  ['missing-key', FRONT({ summary: null }) + BODY()],
  ['extra-key', FRONT({ owner: 'someone' }) + BODY()],
  ['bad-status', FRONT({ status: 'draft' }) + BODY()],
  ['epic-slug-mismatch', FRONT({ epic: 'other-epic' }) + BODY()],
  ['no-steps-block', FRONT() + BODY().replace('```steps', '```text')],
  [
    'unclosed-steps-block',
    FRONT() + '\n## Goal\n\ng\n\n## Done when\n\nd\n\n## Order of work\n\n```steps\n1 | A | -\n',
  ],
  ['bad-step-line', FRONT() + BODY('1 | First | -\nnot a step line\n2 | Proof | 1')],
  ['duplicate-step-number', FRONT() + BODY('1 | First | -\n1 | Again | -\n2 | Proof | 1')],
  ['step-not-increasing', FRONT() + BODY('2 | First | -\n1 | Second | -\n3 | Proof | 2')],
  ['bad-step-need', FRONT() + BODY('1 | First | -\n2 | Second | 7\n3 | Proof | 1')],
  ['missing-section', FRONT() + BODY(STEPS, { goal: false })],
  ['no-frontmatter', BODY()],
];
for (const [kind, text] of CASES)
  test(`problem kind ${kind} is named alone and never throws`, () => {
    const got = kinds(text);
    if (kind === 'no-frontmatter') assert.ok(got.includes(kind));
    else assert.deepEqual(got, [kind]);
  });

test('a need that names a later step is a named problem and the step is kept without it', () => {
  const r = parseEpicFile(FRONT() + BODY('1 | First | 2\n2 | Proof | 1'), {
    basename: 'sample-epic.md',
  });
  assert.deepEqual(
    r.problems.map((p) => p.kind),
    ['bad-step-need'],
  );
  assert.deepEqual(r.steps[0], { n: 1, name: 'First', needs: [] });
});

test('a malformed step line is kept out of the steps and named', () => {
  const r = parseEpicFile(
    FRONT() + BODY('1 | First | -\n0 | Zero | -\nx | Bad | -\n2 | Proof | 1'),
    {
      basename: 'sample-epic.md',
    },
  );
  assert.deepEqual(
    r.steps.map((s) => s.n),
    [1, 2],
  );
  assert.equal(r.problems.filter((p) => p.kind === 'bad-step-line').length, 2);
});

test('a slug that fails the shared slug rule is a bad-slug problem', () => {
  const k = kinds(FRONT({ epic: 'Bad_Slug' }) + BODY(), 'Bad_Slug.md');
  assert.ok(k.includes('bad-slug'));
  assert.deepEqual(kinds(FRONT() + BODY(), 'sample-epic.md'), []);
});

test('a steps fence outside Order of work does not count', () => {
  const text =
    FRONT() +
    '\n## Goal\n\ng\n\n## Done when\n\nd\n\n## Order of work\n\nno block here\n\n## Log\n\n```steps\n1 | A | -\n```\n';
  assert.deepEqual(kinds(text), ['no-steps-block']);
});

test('garbage input returns problems, never an exception', () => {
  for (const input of ['', '---', '---\n---', null, undefined, 42, '\u0000\u0001', '```steps']) {
    const r = parseEpicFile(input, { basename: undefined });
    assert.ok(Array.isArray(r.problems));
    assert.ok(r.problems.length > 0, `expected problems for ${JSON.stringify(input)}`);
  }
  assert.ok(parseEpicFile(GOOD).problems.length === 0, 'no basename means no slug comparison');
});

// listEpicFiles through a tree-reader-shaped stand-in (list + read).
const readerOf = (files) => ({
  // like treeReaderAt.list: the blobs DIRECTLY under dir
  list: (dir) =>
    Object.keys(files).filter(
      (p) => p.startsWith(`${dir}/`) && !p.slice(dir.length + 1).includes('/'),
    ),
  read: (p) => files[p] ?? null,
});

test('listEpicFiles returns slug-passing files and one problem line per other file', () => {
  const dir = EPIC_FOLDER;
  const { files, problems } = listEpicFiles(
    readerOf({
      [`${dir}/uk-pages.md`]: GOOD,
      [`${dir}/Bad_Name.md`]: GOOD,
      [`${dir}/notes.txt`]: 'x',
      [`${dir}/sub/deep.md`]: 'x',
      'docs/other/x.md': 'x',
    }),
  );
  assert.deepEqual(
    files.map((f) => f.slug),
    ['uk-pages'],
  );
  assert.equal(files[0].path, `${dir}/uk-pages.md`);
  assert.equal(files[0].text, GOOD);
  assert.deepEqual(
    problems.map((p) => p.kind),
    ['unexpected-file', 'unexpected-file'],
  );
});

test('listEpicFiles on an absent folder is zero epics, and a throwing reader is a problem', () => {
  assert.deepEqual(listEpicFiles(readerOf({})), { files: [], problems: [] });
  const r = listEpicFiles({
    list() {
      throw new Error('boom');
    },
    read: () => null,
  });
  assert.deepEqual(
    r.problems.map((p) => p.kind),
    ['unreadable-folder'],
  );
});

test('a parked epic needs only its goal and a log line (no done-when, no steps block)', () => {
  const parked =
    FRONT({ status: 'parked' }) + '\n## Goal\n\nWait.\n\n## Log\n\n- 2026-11-28: parked.\n';
  assert.deepEqual(kinds(parked), []);
  // an open epic with the same body still reports them
  const open = FRONT() + '\n## Goal\n\nWait.\n\n## Log\n\n- x\n';
  assert.deepEqual(kinds(open).sort(), ['missing-section', 'missing-section']);
  // a parked epic with no goal is still a problem
  assert.deepEqual(kinds(FRONT({ status: 'parked' }) + '\n## Log\n\n- x\n'), ['missing-section']);
});

test('plan 7000: the doc-pointer lint includes the configured epic folder', () => {
  assert.ok(CORPUS.reincludePrefixes?.includes(`${EPIC_FOLDER}/`));
});

test('plan 7000: the prose-only allowlist applies to EPIC_FOLDER', () => {
  assert.equal(classifyAllowlist(`${EPIC_FOLDER}/uk-prices.md`), 'doc');
  assert.equal(classifyAllowlist(`${EPIC_FOLDER}/x.mjs`), 'other');
});

test('plan 7366: both retired epic folders name the current replacement', () => {
  assert.equal(movedDocFolder('docs/superpowers/plans/2.epics/x.md'), `${EPIC_FOLDER}/`);
  assert.equal(movedDocFolder('docs/superpowers/epics/x.md'), `${EPIC_FOLDER}/`);
});
