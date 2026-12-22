// scripts/coord/plan-file-list.test.mjs (plan 4376) — name-pair of the new leaf module
// plan-file-list.mjs (the one-line justification for a new test file).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  validateFileListEntry,
  parseFilesThisPlanChanges,
  FILES_THIS_PLAN_MAY_CHANGE_HEADING,
  FILES_THIS_PLAN_MAY_CHANGE_HEADING_RX,
  REFRESH_COPIES_ONLY_ANNOTATION,
} from './plan-file-list.mjs';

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
  const empty = {
    present: false,
    definitePresent: false,
    possiblePresent: false,
    paths: [],
    invalid: [],
    definite: [],
    possible: [],
    definiteEntries: [],
  };
  assert.deepEqual(parseFilesThisPlanChanges('# X\n\nprose with `scripts/a.mjs`\n'), empty);
  assert.deepEqual(parseFilesThisPlanChanges(undefined), empty);
});

test('parseFilesThisPlanChanges: reads valid bullets, ignores prose, trailing text, other sections', () => {
  const body = [
    '# X',
    'Mentions `scripts/outside.mjs` in prose.',
    '',
    '## Files this plan changes',
    '',
    '- `scripts/a.mjs`',
    '- `scripts/b.mjs` (the `fooBar` helper)',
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
    '- `scripts/*.mjs` and `scripts/hidden.mjs`',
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
  assert.deepEqual(
    { present: r.present, paths: r.paths, invalid: r.invalid },
    { present: true, paths: [], invalid: [] },
  );
});

test('7263: recovers every path from the legacy 6972 bullet and diagnoses it once', () => {
  const line =
    '- `backend/scripts/market-status-ends.mjs`, `scripts/project/market-status.test.mjs`, ' +
    '`scripts/coord/battery-test-map.json`, `backend/data/record-ends.json` (files of plan 6969)';
  const { paths, invalid } = parseFilesThisPlanChanges('## Files this plan changes\n' + line);
  assert.deepEqual(paths, [
    'backend/scripts/market-status-ends.mjs',
    'scripts/project/market-status.test.mjs',
    'scripts/coord/battery-test-map.json',
    'backend/data/record-ends.json',
  ]);
  assert.equal(invalid.length, 1);
  assert.equal(invalid[0].line, line);
  assert.match(invalid[0].reason, /several-paths-on-one-bullet.*one backticked path per bullet/);
  for (const path of paths.slice(1)) assert.ok(invalid[0].reason.includes(path), path);
});

test('7263: ignores duplicates, bare tokens, templates and invalid additional spans', () => {
  const body = [
    '## Files this plan changes',
    '- `scripts/x.mjs` repeats `scripts/x.mjs` and mentions `checkedAt`',
    '- `package.json` mentions `README.md` and `backend/data/<CC>/<plan-id>.json`',
    '- `scripts/x.mjs` mentions `scripts/*.mjs` and `C:/tmp/x.mjs`',
  ].join('\n');
  const parsed = parseFilesThisPlanChanges(body);
  assert.equal(parsed.present, true);
  assert.deepEqual(parsed.paths, ['scripts/x.mjs', 'package.json']);
  assert.deepEqual(parsed.invalid, []);
});

test('7263: scans a repeated first entry and recovers a distinct bracketed route only once', () => {
  const route = 'frontend/src/app/veterinar/[city]/page.tsx';
  const body = [
    '## Files this plan changes',
    '- `scripts/x.mjs`',
    '- `scripts/x.mjs` and its route `' + route + '` (see `' + route + '`)',
  ].join('\n');
  const { paths, invalid } = parseFilesThisPlanChanges(body);
  assert.deepEqual(paths, ['scripts/x.mjs', route]);
  assert.equal(invalid.length, 1);
  assert.equal(invalid[0].reason.split(route).length, 2);
});

test('7263: declared folders cover full paths and folder-relative nested examples', () => {
  const folder = 'backend/data/record-identity/7273-gb/';
  const body = [
    '## Files this plan changes',
    '- `' + folder + '` (for example `' + folder + 'a.json` and `7273-gb/b.json`)',
    '- `scripts/x.mjs` with `7273-gb/c.json` and `' + folder + 'd.json`',
    '- `scripts/y.mjs` and `docs/coord/examples/`, including `examples/a.md`',
  ].join('\n');
  const { paths, invalid } = parseFilesThisPlanChanges(body);
  // A folder-relative path on a later bullet could be a separate write, so register it.
  assert.deepEqual(paths, [
    folder,
    'scripts/x.mjs',
    '7273-gb/c.json',
    'scripts/y.mjs',
    'docs/coord/examples/',
  ]);
  assert.equal(invalid.length, 3);
  for (const example of [folder + 'a.json', '7273-gb/b.json']) {
    assert.ok(invalid[0].reason.includes(example), example);
  }
});

test('7263: an earlier folder basename cannot hide an extra write on a later bullet', () => {
  const bullet = '- `scripts/y.mjs` and `scripts/coord/battery-test-map.json`';
  const body = ['## Files this plan changes', '- `docs/coord/scripts/`', bullet].join('\n');
  const { paths, invalid } = parseFilesThisPlanChanges(body);
  assert.deepEqual(paths, [
    'docs/coord/scripts/',
    'scripts/y.mjs',
    'scripts/coord/battery-test-map.json',
  ]);
  assert.equal(invalid.length, 1);
  assert.equal(invalid[0].line, bullet);
  assert.match(invalid[0].reason, /^several-paths-on-one-bullet/);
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
  assert.deepEqual(
    { present: l1.present, paths: l1.paths, invalid: l1.invalid },
    { present: true, paths: [], invalid: [] },
  );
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

test('parseFilesThisPlanChanges: a fence line with text after the run does not close the fence (plan 8138 review 2)', () => {
  const body = [
    '## Files this plan changes',
    '- `scripts/a.mjs`',
    '```md',
    '```js',
    '- `scripts/fenced.mjs`',
    '``` not closing',
    '- `scripts/fenced2.mjs`',
    '```  ',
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

// ───────────── plan 8138: the optional `## Files this plan may change` section ─────────────

const DEF = '## Files this plan changes';
const POS = '## Files this plan may change';
const body = (...lines) => lines.join('\n');

test('8138: the possible heading constant and regex match the exact heading only', () => {
  assert.equal(FILES_THIS_PLAN_MAY_CHANGE_HEADING, 'Files this plan may change');
  assert.ok(FILES_THIS_PLAN_MAY_CHANGE_HEADING_RX.test(POS));
  assert.ok(!FILES_THIS_PLAN_MAY_CHANGE_HEADING_RX.test('## Files this plan may change today'));
  assert.equal(REFRESH_COPIES_ONLY_ANNOTATION, 'refresh-copies only');
});

test('8138: a definite-only plan keeps its old fields; definite mirrors paths, possible is empty', () => {
  const r = parseFilesThisPlanChanges(body(DEF, '', '- `scripts/a.mjs`', '- `docs/x/y/`'));
  assert.deepEqual(r.paths, ['scripts/a.mjs', 'docs/x/y/']);
  assert.deepEqual(r.definite, r.paths);
  assert.deepEqual(r.possible, []);
  assert.equal(r.possiblePresent, false);
  assert.deepEqual(r.invalid, []);
  assert.deepEqual(r.definiteEntries, [
    { path: 'scripts/a.mjs', refreshCopiesOnly: false },
    { path: 'docs/x/y/', refreshCopiesOnly: false },
  ]);
});

test('8138: both sections parse separately and paths is the union, definite first', () => {
  const r = parseFilesThisPlanChanges(
    body(
      DEF,
      '- `scripts/a.mjs`',
      '',
      POS,
      '- `scripts/b.mjs`',
      '- `scripts/a.mjs`',
      '',
      '## Next',
    ),
  );
  assert.deepEqual(r.definite, ['scripts/a.mjs']);
  assert.deepEqual(r.possible, ['scripts/b.mjs']);
  assert.deepEqual(r.paths, ['scripts/a.mjs', 'scripts/b.mjs']);
  assert.equal(r.present, true);
  assert.equal(r.possiblePresent, true);
  assert.deepEqual(r.invalid, []);
});

test('8138: definite coverage wins, exact match and parent folder', () => {
  const r = parseFilesThisPlanChanges(
    body(
      DEF,
      '- `scripts/coord/a.mjs`',
      '- `frontend/src/lib/`',
      '',
      POS,
      '- `scripts/coord/a.mjs`',
      '- `frontend/src/lib/akut-card.ts`',
      '- `frontend/src/lib/deep/folder/`',
      '- `shared/src/other.ts`',
    ),
  );
  assert.deepEqual(r.possible, ['shared/src/other.ts']);
  assert.deepEqual(r.paths, ['scripts/coord/a.mjs', 'frontend/src/lib/', 'shared/src/other.ts']);
  // a possible FOLDER does not cover a definite file: the definite stays definite
  const r2 = parseFilesThisPlanChanges(
    body(DEF, '- `scripts/coord/a.mjs`', '', POS, '- `scripts/coord/sub/dir/`'),
  );
  assert.deepEqual(r2.definite, ['scripts/coord/a.mjs']);
  assert.deepEqual(r2.possible, ['scripts/coord/sub/dir/']);
});

test('8138: possible without definite is invalid but its paths stay in paths', () => {
  const only = parseFilesThisPlanChanges(body(POS, '- `scripts/b.mjs`'));
  assert.equal(only.present, true);
  assert.equal(only.definitePresent, false);
  assert.deepEqual(only.paths, ['scripts/b.mjs']);
  assert.deepEqual(only.definite, []);
  assert.equal(only.invalid.length, 1);
  assert.match(only.invalid[0].reason, /^possible-without-definite/);
  assert.equal(only.invalid[0].section, 'possible');
  // an empty definite section (prose only) is the same
  const emptyDef = parseFilesThisPlanChanges(body(DEF, '(none)', '', POS, '- `scripts/b.mjs`'));
  assert.match(emptyDef.invalid.at(-1).reason, /^possible-without-definite/);
  assert.deepEqual(emptyDef.paths, ['scripts/b.mjs']);
  // a definite section with only an invalid bullet has zero valid definite paths
  const badDef = parseFilesThisPlanChanges(body(DEF, '- `backend/`', '', POS, '- `scripts/b.mjs`'));
  assert.ok(badDef.invalid.some((i) => /^possible-without-definite/.test(i.reason)));
  // an empty possible section beside a valid definite is fine
  const emptyPos = parseFilesThisPlanChanges(body(DEF, '- `scripts/a.mjs`', '', POS, '(nothing)'));
  assert.equal(emptyPos.possiblePresent, true);
  assert.deepEqual(emptyPos.invalid, []);
  assert.deepEqual(emptyPos.possible, []);
});

test('8138: possible section follows the same malformed, sub-heading, duplicate and R7 rules', () => {
  const r = parseFilesThisPlanChanges(
    body(
      DEF,
      '- `scripts/a.mjs`',
      '',
      POS,
      '- `scripts/b.mjs`',
      '  - `scripts/nested.mjs`',
      '- not a path',
      '- `backend/`',
      '### Sub',
      '- `scripts/c.mjs`',
    ),
  );
  assert.ok(r.invalid.every((i) => i.section === 'possible'));
  assert.ok(r.invalid.some((i) => /not-a-top-level-bullet/.test(i.reason)));
  assert.ok(r.invalid.some((i) => /first token is not a backticked path/.test(i.reason)));
  assert.ok(r.invalid.some((i) => /shallower/.test(i.reason)));
  assert.ok(r.invalid.some((i) => /sub-heading-inside-list/.test(i.reason)));
  assert.deepEqual(r.possible, ['scripts/b.mjs', 'scripts/c.mjs']);
  // a repeated possible heading is duplicate-section and entries still merge
  const dup = parseFilesThisPlanChanges(
    body(DEF, '- `scripts/a.mjs`', POS, '- `scripts/b.mjs`', '## Mid', POS, '- `scripts/c.mjs`'),
  );
  assert.deepEqual(dup.possible, ['scripts/b.mjs', 'scripts/c.mjs']);
  assert.equal(dup.invalid.length, 1);
  assert.match(dup.invalid[0].reason, /^duplicate-section/);
  assert.equal(dup.invalid[0].section, 'possible');
  // R7 recovery inside the possible section
  const rec = parseFilesThisPlanChanges(
    body(
      DEF,
      '- `scripts/a.mjs`',
      POS,
      '- `docs/runbooks/cloud-routines/` mentions `docs/runbooks/cloud-routines/x.md` and `scripts/q.mjs`',
    ),
  );
  assert.deepEqual(rec.possible, ['docs/runbooks/cloud-routines/', 'scripts/q.mjs']);
  assert.match(rec.invalid[0].reason, /^several-paths-on-one-bullet/);
  assert.equal(rec.invalid[0].section, 'possible');
});

test('8138: a section ends at the other kind heading; fenced examples do not count', () => {
  const r = parseFilesThisPlanChanges(
    body(DEF, '- `scripts/a.mjs`', POS, '- `scripts/b.mjs`', DEF, '- `scripts/c.mjs`'),
  );
  assert.deepEqual(r.definite, ['scripts/a.mjs', 'scripts/c.mjs']);
  assert.deepEqual(r.possible, ['scripts/b.mjs']);
  assert.match(r.invalid[0].reason, /^duplicate-section/);
  const fenced = parseFilesThisPlanChanges(
    body('```md', POS, '- `scripts/b.mjs`', '```', '', DEF, '- `scripts/a.mjs`'),
  );
  assert.equal(fenced.possiblePresent, false);
  assert.deepEqual(fenced.invalid, []);
  assert.deepEqual(fenced.paths, ['scripts/a.mjs']);
  const fencedOnly = parseFilesThisPlanChanges(body('````md', POS, '- `x/y/z.mjs`', '````'));
  assert.equal(fencedOnly.present, false);
});

test('8138: refresh-copies only sets refreshCopiesOnly on a definite file or folder entry, exactly', () => {
  const r = parseFilesThisPlanChanges(
    body(
      DEF,
      '- `backend/data/page-sets/SE/item-1.json` refresh-copies only',
      '- `backend/data/page-sets/SE/` refresh-copies only  ',
      '- `backend/data/page-sets/NO/item-2.json`',
      '- `backend/data/page-sets/NO/item-4.json` refresh-copies only, plus more',
      '- `backend/data/page-sets/SE/item-1.json`',
    ),
  );
  assert.deepEqual(r.definiteEntries, [
    { path: 'backend/data/page-sets/SE/item-1.json', refreshCopiesOnly: true },
    { path: 'backend/data/page-sets/SE/', refreshCopiesOnly: true },
    { path: 'backend/data/page-sets/NO/item-2.json', refreshCopiesOnly: false },
    { path: 'backend/data/page-sets/NO/item-4.json', refreshCopiesOnly: false },
    { path: 'backend/data/page-sets/SE/item-1.json', refreshCopiesOnly: false },
  ]);
  // entries are not deduplicated, `definite` is
  assert.equal(new Set(r.definite).size, r.definite.length);
  assert.deepEqual(r.invalid, []);
});

test('8138: a near-miss spelling of the annotation is invalid, never silently unannotated', () => {
  const misspelled = [
    'refresh copies only',
    'Refresh-copies only',
    'refresh-copies-only',
    'refresh-copies only.',
    'refresh_copies only',
    ': refresh-copies only',
  ];
  const r = parseFilesThisPlanChanges(
    body(
      DEF,
      ...misspelled.map((text, i) => `- \`backend/data/page-sets/SE/item-${i}.json\` ${text}`),
      '- `backend/data/page-sets/SE/item-90.json` refresh-copies only, plus more',
      POS,
      '- `backend/data/page-sets/SE/item-91.json` Refresh copies only',
    ),
  );
  assert.equal(r.invalid.length, misspelled.length + 1);
  for (const entry of r.invalid) {
    assert.match(entry.reason, /^annotation-misspelled/);
    assert.ok(entry.reason.includes('`refresh-copies only`'), entry.reason);
  }
  assert.equal(r.invalid.at(-1).section, 'possible');
  assert.deepEqual(
    r.definiteEntries.map((e) => e.refreshCopiesOnly),
    [...misspelled.map(() => false), false],
  );
});

test('8138: the annotation in the possible section is invalid, grants nothing, and the path stays', () => {
  const r = parseFilesThisPlanChanges(
    body(
      DEF,
      '- `scripts/a.mjs`',
      POS,
      '- `backend/data/page-sets/SE/item-9.json` refresh-copies only',
    ),
  );
  assert.equal(r.invalid.length, 1);
  assert.match(r.invalid[0].reason, /^annotation-in-possible-section/);
  assert.equal(r.invalid[0].section, 'possible');
  assert.deepEqual(r.possible, ['backend/data/page-sets/SE/item-9.json']);
  assert.deepEqual(r.definiteEntries, [{ path: 'scripts/a.mjs', refreshCopiesOnly: false }]);
});

test('8138: plan 8135 shape, six possible implementation files and two definite tests', () => {
  const six = [
    'shared/src/search-card-item.ts',
    'shared/src/search-card-price-rows.ts',
    'frontend/src/lib/item-card/card-price.ts',
    'frontend/src/lib/item-card/right-chip.ts',
    'frontend/src/lib/city-stats.ts',
    'frontend/src/lib/akut-card.ts',
  ];
  const tests = [
    'frontend/src/lib/__tests__/search-card-price-rows.parity.test.ts',
    'backend/tests/seed-pricelist-rescrape-dedup-sanity.test.ts',
  ];
  const r = parseFilesThisPlanChanges(
    body(
      DEF,
      '',
      ...tests.map((p) => `- \`${p}\``),
      '',
      POS,
      '',
      ...six.map((p) => `- \`${p}\``),
      '',
      '## Spec-pass verdict',
    ),
  );
  assert.deepEqual(r.definite, tests);
  assert.deepEqual(r.possible, six);
  assert.deepEqual(r.paths, [...tests, ...six]);
  assert.equal(r.definiteEntries.length, 2);
  assert.ok(r.definiteEntries.every((e) => !e.refreshCopiesOnly));
  assert.deepEqual(r.invalid, []);
});
