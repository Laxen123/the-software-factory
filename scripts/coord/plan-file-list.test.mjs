// scripts/coord/plan-file-list.test.mjs (plan 4376) — name-pair of the new leaf module
// plan-file-list.mjs (the one-line justification for a new test file).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateFileListEntry, parseFilesThisPlanChanges } from './plan-file-list.mjs';

test('validateFileListEntry: accepts files (existing or new) and deep folders', () => {
  for (const ok of [
    'scripts/coord/queue-drain.mjs',
    'package.json',
    'docs/new/never-existed.md',
    'docs/runbooks/cloud-routines/',
    'a/b/c/',
  ]) {
    assert.equal(validateFileListEntry(ok), null, ok);
  }
});

test('validateFileListEntry: rejects shallow folders, globs, absolute, dot, tilde, .., spaces, backslash', () => {
  const bad = [
    '',
    'backend/',
    'backend/scripts/',
    'scripts/*.mjs',
    'scripts/a?.mjs',
    'scripts/{a,b}.mjs',
    'C:/repo/x.mjs',
    'c:x.mjs',
    '/etc/passwd',
    './scripts/a.mjs',
    '~/x.mjs',
    'scripts/../x.mjs',
    '../x.mjs',
    'scripts/a b.mjs',
    'scripts\\a.mjs',
    'scripts//a.mjs',
    'scripts/./coord/x.mjs',
    'scripts/coord/.',
    'a/b/./',
  ];
  for (const entry of bad) {
    assert.equal(typeof validateFileListEntry(entry), 'string', `expected "${entry}" invalid`);
  }
  assert.equal(validateFileListEntry(undefined), 'empty entry');
});

test('parseFilesThisPlanChanges: absent section', () => {
  assert.deepEqual(parseFilesThisPlanChanges('# X\n\nprose with `scripts/a.mjs`\n'), {
    present: false,
    paths: [],
    invalid: [],
  });
  assert.deepEqual(parseFilesThisPlanChanges(undefined), {
    present: false,
    paths: [],
    invalid: [],
  });
});

test('parseFilesThisPlanChanges: reads valid bullets, ignores prose, trailing text, other sections', () => {
  const body = [
    '# X',
    'Mentions `scripts/outside.mjs` in prose.',
    '',
    '## Files this plan changes',
    '',
    '- `scripts/a.mjs`',
    '- `scripts/b.mjs` (new, trailing prose ignored)',
    '* `docs/deep/dir/x/`',
    '- `scripts/a.mjs`',
    '',
    '(a closing note, not a bullet, mentioning `scripts/note.mjs`)',
    '',
    '## Do not touch',
    '',
    '- `scripts/never.mjs`',
    '',
  ].join('\n');
  const r = parseFilesThisPlanChanges(body);
  assert.equal(r.present, true);
  assert.deepEqual(r.paths, ['scripts/a.mjs', 'scripts/b.mjs', 'docs/deep/dir/x/']);
  assert.deepEqual(r.invalid, []);
});

test('parseFilesThisPlanChanges: invalid entries are reported with the bullet and a reason', () => {
  const body = [
    '## Files this plan changes',
    '',
    '- `backend/`',
    '- scripts/no-backticks.mjs',
    '- `scripts/*.mjs`',
    '- `scripts/ok.mjs`',
    '',
  ].join('\n');
  const r = parseFilesThisPlanChanges(body);
  assert.deepEqual(r.paths, ['scripts/ok.mjs']);
  assert.equal(r.invalid.length, 3);
  assert.equal(r.invalid[0].line, '- `backend/`');
  assert.match(r.invalid[0].reason, /shallower/);
  assert.match(r.invalid[1].reason, /not a backticked path/);
  assert.match(r.invalid[2].reason, /glob/);
});

test('parseFilesThisPlanChanges: present but empty section', () => {
  const r = parseFilesThisPlanChanges('## Files this plan changes\n\n(none yet)\n\n## Next\n');
  assert.deepEqual(r, { present: true, paths: [], invalid: [] });
});

test('parseFilesThisPlanChanges: a fenced illustration of the section does not count', () => {
  const body = [
    '# X',
    '```md',
    '## Files this plan changes',
    '- `scripts/fenced.mjs`',
    '```',
    '',
  ].join('\n');
  assert.equal(parseFilesThisPlanChanges(body).present, false);
  // ...and a fenced bullet inside a REAL section is not read either
  const real = [
    '## Files this plan changes',
    '```',
    '- `scripts/fenced.mjs`',
    '```',
    '- `scripts/real.mjs`',
  ].join('\n');
  assert.deepEqual(parseFilesThisPlanChanges(real).paths, ['scripts/real.mjs']);
});

test('parseFilesThisPlanChanges: heading is exact (a near-miss heading is not the section) and CRLF tolerated', () => {
  assert.equal(
    parseFilesThisPlanChanges('## Files this plan changes today\n- `scripts/a.mjs`\n').present,
    false,
  );
  const r = parseFilesThisPlanChanges('## Files this plan changes\r\n\r\n- `scripts/a.mjs`\r\n');
  assert.deepEqual(r.paths, ['scripts/a.mjs']);
});

test('parseFilesThisPlanChanges: duplicate sections are invalid AND their entries are merged', () => {
  const body = [
    '## Files this plan changes',
    '- `scripts/a.mjs`',
    '',
    '## Other',
    '- `scripts/other.mjs`',
    '',
    '## Files this plan changes',
    '- `scripts/b.mjs`',
    '- `scripts/a.mjs`',
    '',
  ].join('\n');
  const r = parseFilesThisPlanChanges(body);
  assert.equal(r.present, true);
  assert.deepEqual(r.paths, ['scripts/a.mjs', 'scripts/b.mjs']);
  assert.equal(r.invalid.length, 1);
  assert.match(r.invalid[0].reason, /duplicate-section/);
  // a fenced second heading is not a duplicate
  const fenced =
    '## Files this plan changes\n- `scripts/a.mjs`\n```\n## Files this plan changes\n```\n';
  assert.deepEqual(parseFilesThisPlanChanges(fenced).invalid, []);
});

test('validateFileListEntry: square brackets are allowed (Next.js routes); * ? { } are not', () => {
  assert.equal(
    validateFileListEntry('frontend/src/app/veterinar/[city]/klinik/[record]/page.tsx'),
    null,
  );
  assert.equal(validateFileListEntry('scripts/[ab].mjs'), null);
  for (const c of ['*', '?', '{', '}']) {
    assert.match(validateFileListEntry(`scripts/a${c}.mjs`), /glob/, c);
  }
});

test('validateFileListEntry: a drive-letter path is rejected with its own reason', () => {
  assert.match(validateFileListEntry('C:/repo/x.mjs'), /drive letter/);
});

test('parseFilesThisPlanChanges: a deeper heading inside the section is invalid, later bullets still parsed', () => {
  const body = [
    '## Files this plan changes',
    '- `scripts/a.mjs`',
    '',
    '### Not touched',
    '- `scripts/never.mjs`',
    '- not backticked',
    '',
    '## Next',
    '- `scripts/after.mjs`',
    '',
  ].join('\n');
  const r = parseFilesThisPlanChanges(body);
  assert.deepEqual(r.paths, ['scripts/a.mjs', 'scripts/never.mjs']);
  assert.equal(r.invalid.length, 2);
  assert.match(r.invalid[0].reason, /sub-heading-inside-list/);
  assert.match(r.invalid[1].reason, /not a backticked path/);
  // any deeper level, and a level-1 heading still ends it
  for (const h of ['####', '######']) {
    const x = parseFilesThisPlanChanges(
      `## Files this plan changes\n${h} Sub\n- \`scripts/x.mjs\`\n`,
    );
    assert.deepEqual(x.paths, ['scripts/x.mjs']);
    assert.match(x.invalid[0].reason, /sub-heading-inside-list/);
  }
  const l1 = parseFilesThisPlanChanges('## Files this plan changes\n# Top\n- `scripts/x.mjs`\n');
  assert.deepEqual(l1, { present: true, paths: [], invalid: [] });
});

test('parseFilesThisPlanChanges: marker lines carrying a backtick are invalid (R3)', () => {
  const body = [
    '## Files this plan changes',
    '- `scripts/a.mjs`',
    '+ `scripts/plus.mjs`',
    '\u2022 `scripts/bullet.mjs`',
    '  \u2022 `scripts/bullet2.mjs`',
    '1. `scripts/num.mjs`',
    '2) `scripts/num2.mjs`',
    '3. edit `scripts/num3.mjs` too',
    '  - `scripts/nested.mjs`',
    '  * `scripts/nested2.mjs`',
    '\t* `scripts/tab.mjs`',
    '',
  ].join('\n');
  const r = parseFilesThisPlanChanges(body);
  assert.deepEqual(r.paths, ['scripts/a.mjs']);
  assert.equal(r.invalid.length, 9);
  for (const i of r.invalid) assert.match(i.reason, /not-a-top-level-bullet/);
});

test('parseFilesThisPlanChanges: EVERY other list-marker line is invalid, whatever it says (R3)', () => {
  const bullet = String.fromCharCode(0x2022);
  const body = [
    '## Files this plan changes',
    '- `scripts/a.mjs`',
    '1. scripts/other.mjs',
    '  - scripts/b.mjs',
    '+ scripts/c.mjs and more words',
    `${bullet} docs/runbooks/cloud-routines/`,
    '1. package.json',
    '  - scripts/a.mjs, scripts/b.mjs',
    '1. docs/runbooks/guide.markdown',
    '  2) see T7',
    '  - https://github.com/org/repo/blob/x/README.md',
    '',
  ].join('\n');
  const r = parseFilesThisPlanChanges(body);
  assert.deepEqual(r.paths, ['scripts/a.mjs']);
  assert.equal(r.invalid.length, 9);
  for (const i of r.invalid) assert.match(i.reason, /not-a-top-level-bullet/);
});

test('parseFilesThisPlanChanges: a line with no list marker is prose and ignored (R4)', () => {
  const body = [
    '## Files this plan changes',
    '- `scripts/a.mjs`',
    '',
    '(T7/T8 edit plan bodies and `docs/handoff/infra-debt.md` on master)',
    'Plain prose line with `scripts/note.mjs`.',
    '  An indented note, see https://example.com/x.html',
    '',
  ].join('\n');
  const r = parseFilesThisPlanChanges(body);
  assert.deepEqual(r.paths, ['scripts/a.mjs']);
  assert.deepEqual(r.invalid, []);
});

test('parseFilesThisPlanChanges: a ``` snippet inside a ```` example does not end the fence', () => {
  const body = [
    '````md',
    '```js',
    'x',
    '```',
    '## Not a real heading',
    '- `scripts/fenced.mjs`',
    '````',
    '## Files this plan changes',
    '- `scripts/a.mjs`',
    '~~~',
    '## also fenced',
    '~~~',
    '- `scripts/b.mjs`',
    '',
  ].join('\n');
  const r = parseFilesThisPlanChanges(body);
  assert.deepEqual(r.paths, ['scripts/a.mjs', 'scripts/b.mjs']);
  assert.deepEqual(r.invalid, []);
});

test('parseFilesThisPlanChanges: a drive-letter and a bracketed route entry (R5, R6)', () => {
  const body = [
    '## Files this plan changes',
    '- `C:/repo/x.mjs`',
    '- `frontend/src/app/veterinar/[city]/klinik/[record]/page.tsx`',
    '',
  ].join('\n');
  const r = parseFilesThisPlanChanges(body);
  assert.deepEqual(r.paths, ['frontend/src/app/veterinar/[city]/klinik/[record]/page.tsx']);
  assert.equal(r.invalid.length, 1);
  assert.match(r.invalid[0].reason, /drive letter/);
});
