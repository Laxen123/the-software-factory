// Name-pair tests for a genuinely new standalone merge-driver module (plan 7197).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanGitEnv } from '../test-helpers/clean-git-env.mjs';
import { gitIn, initRepo } from '../test-helpers/git-fixture.mjs';

const driver = fileURLToPath(new URL('./keyed-json-merge-driver.mjs', import.meta.url));
const env = cleanGitEnv();
const MAP = ['causes'];
const LIST = ['.', 'id'];

// The stores' own byte format: json.dumps(..., ensure_ascii=False, indent=2) plus a newline.
const doc = (value) => `${JSON.stringify(value, null, 2)}\n`;

function resolve(base, ours, theirs, args, childEnv = env) {
  const root = mkdtempSync(join(tmpdir(), 'keyed-json-driver-'));
  try {
    const paths = ['O', 'A', 'B'].map((name) => join(root, name));
    [base, ours, theirs].forEach((text, i) => writeFileSync(paths[i], text));
    const child = spawnSync(process.execPath, [driver, ...paths, ...args], {
      env: childEnv,
      encoding: 'utf8',
    });
    assert.equal(child.error, undefined);
    return { status: child.status, text: readFileSync(paths[1], 'utf8'), stderr: child.stderr };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// The merged text, checked to be the same whichever side is ours.
function clean(base, a, b, args) {
  const one = resolve(base, a, b, args);
  const two = resolve(base, b, a, args);
  assert.equal(one.status, 0, one.text);
  assert.equal(two.status, 0, two.text);
  assert.equal(one.text, two.text);
  assert.equal(one.stderr, '');
  return one.text;
}

const pick = ({ status, text }) => ({ status, text });

function conflict(result) {
  assert.equal(result.status, 1);
  assert.match(result.text, /^<<<<<<< ours$/m);
  assert.match(result.text, /^>>>>>>> theirs$/m);
}

const cause = (text, kind = 'pipeline-read') => ({ kind, text });
const causes = (map, comment = 'The root causes.') => doc({ _comment: comment, causes: map });
const line = (id, date, extra = {}) => ({
  id,
  recordId: id.split('-').slice(0, 2).join('-'),
  date,
  kind: 'observed',
  what: `Line ${id}`,
  ...extra,
});

test('object map: distinct new entries on both sides are both kept, base order then by key', () => {
  const base = causes({ 'm-base': cause('m'), 'b-base': cause('b') });
  const ours = causes({ 'm-base': cause('m'), 'b-base': cause('b'), 'z-new': cause('z') });
  const theirs = causes({ 'm-base': cause('m'), 'b-base': cause('b'), 'a-new': cause('a') });
  const text = clean(base, ours, theirs, MAP);
  assert.deepEqual(Object.keys(JSON.parse(text).causes), ['m-base', 'b-base', 'a-new', 'z-new']);
  assert.equal(text.endsWith('}\n'), true);
});

test('id list: distinct new entries on both sides are both kept, base order then by date and id', () => {
  const base = doc([
    line('record-9-2026-11-02-1', '2026-11-02'),
    line('record-1-2026-11-01-1', '2026-11-01'),
  ]);
  const ours = doc([
    ...JSON.parse(base),
    line('record-2-2026-11-20-1', '2026-11-20'),
    line('record-5-2026-11-03-1', '2026-11-03'),
  ]);
  const theirs = doc([...JSON.parse(base), line('record-3-2026-11-03-1', '2026-11-03')]);
  const text = clean(base, ours, theirs, LIST);
  assert.deepEqual(
    JSON.parse(text).map((entry) => entry.id),
    [
      'record-9-2026-11-02-1',
      'record-1-2026-11-01-1',
      'record-3-2026-11-03-1',
      'record-5-2026-11-03-1',
      'record-2-2026-11-20-1',
    ],
  );
});

test('the same entry added on both sides is one entry', () => {
  const base = causes({ x: cause('x') });
  const both = causes({ x: cause('x'), y: cause('y') });
  assert.equal(clean(base, both, both, MAP), both);
  const listBase = doc([line('record-1-2026-11-01-1', '2026-11-01')]);
  const listBoth = doc([...JSON.parse(listBase), line('record-2-2026-11-02-1', '2026-11-02')]);
  assert.equal(clean(listBase, listBoth, listBoth, LIST), listBoth);
});

test('a change on one side wins: a closed line on one side, a new line on the other', () => {
  const open = line('record-1-2026-11-01-1', '2026-11-01');
  const base = doc([open, line('record-4-2026-11-01-1', '2026-11-01')]);
  const closed = { ...open, closed: { date: '2026-12-01', how: 'fixed by plan 7197' } };
  const ours = doc([closed, line('record-4-2026-11-01-1', '2026-11-01')]);
  const theirs = doc([...JSON.parse(base), line('record-2-2026-11-30-1', '2026-11-30')]);
  const merged = JSON.parse(clean(base, ours, theirs, LIST));
  assert.deepEqual(merged, [
    closed,
    line('record-4-2026-11-01-1', '2026-11-01'),
    line('record-2-2026-11-30-1', '2026-11-30'),
  ]);
  // Object map: a changed text on one side, a new cause on the other.
  const mapBase = causes({ x: cause('old') });
  const mapMerged = JSON.parse(
    clean(mapBase, causes({ x: cause('new') }), causes({ x: cause('old'), y: cause('y') }), MAP),
  );
  assert.deepEqual(mapMerged.causes, { x: cause('new'), y: cause('y') });
});

test('a removal on one side with no change on the other removes the entry', () => {
  const base = causes({ x: cause('x'), y: cause('y') });
  const merged = JSON.parse(clean(base, causes({ y: cause('y') }), base, MAP));
  assert.deepEqual(merged.causes, { y: cause('y') });
});

test('a different change of one entry on both sides is a conflict with markers', () => {
  const base = causes({ x: cause('old') });
  const named = resolve(base, causes({ x: cause('ours') }), causes({ x: cause('theirs') }), MAP);
  conflict(named);
  // The reason names the entry, so a person settling the conflict knows where to look.
  assert.match(
    named.stderr,
    /keyed-json-merge-driver: .*entry x changed differently on both sides/,
  );
  // Different fields of one entry still conflict, with whole-file markers when Git's text merge was clean.
  const fields = { pageQuote: 'q', cause: 'c', note: 'n', source: 's' };
  const listBase = doc([line('record-1-2026-11-01-1', '2026-11-01', fields)]);
  const ours = doc([line('record-1-2026-11-01-1', '2026-11-01', { ...fields, kind: 'missing' })]);
  const theirs = doc([
    line('record-1-2026-11-01-1', '2026-11-01', { ...fields, source: 'theirs' }),
  ]);
  const result = resolve(listBase, ours, theirs, LIST);
  conflict(result);
  assert.equal(result.text, `<<<<<<< ours\n${ours}=======\n${theirs}>>>>>>> theirs\n`);
});

test('a conflict still leaves whole-file markers with no git on PATH', () => {
  const base = causes({ x: cause('old') });
  const ours = causes({ x: cause('ours') });
  const theirs = causes({ x: cause('theirs') });
  // The driver needs no git of its own: the file must still show both sides.
  const result = resolve(base, ours, theirs, MAP, { ...env, PATH: '' });
  conflict(result);
  assert.equal(result.text, `<<<<<<< ours\n${ours}=======\n${theirs}>>>>>>> theirs\n`);
});

test('a keyed conflict is marked even when the text merge conflicts elsewhere in the file', () => {
  const fields = { pageQuote: 'q', cause: 'old', note: 'n', source: 's' };
  const a1 = line('record-1-2026-11-01-1', '2026-11-01', fields);
  const b2 = line('record-2-2026-11-02-1', '2026-11-02');
  const base = doc([a1, b2]);
  const ours = doc([{ ...a1, kind: 'missing' }, b2, line('record-3-2026-11-03-1', '2026-11-03')]);
  const theirs = doc([{ ...a1, cause: 'new' }, b2, line('record-4-2026-11-04-1', '2026-11-04')]);
  const result = resolve(base, ours, theirs, LIST);
  conflict(result);
  // Whole-file markers: the person settling it sees both sides of the conflicting entry.
  assert.equal(result.text, `<<<<<<< ours\n${ours}=======\n${theirs}>>>>>>> theirs\n`);
});

test('an unreadable input still leaves markers around what can be read', () => {
  const root = mkdtempSync(join(tmpdir(), 'keyed-json-driver-'));
  try {
    const ours = causes({ x: cause('ours') });
    const theirs = causes({ x: cause('theirs') });
    writeFileSync(join(root, 'A'), ours);
    writeFileSync(join(root, 'B'), theirs);
    const child = spawnSync(
      process.execPath,
      [driver, join(root, 'missing-base'), join(root, 'A'), join(root, 'B'), ...MAP],
      { env, encoding: 'utf8' },
    );
    assert.equal(child.status, 1);
    assert.match(child.stderr, /keyed-json-merge-driver: /);
    assert.equal(
      readFileSync(join(root, 'A'), 'utf8'),
      `<<<<<<< ours\n${ours}=======\n${theirs}>>>>>>> theirs\n`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a byte that is not UTF-8 is a conflict, never rewritten', () => {
  const root = mkdtempSync(join(tmpdir(), 'keyed-json-driver-'));
  try {
    const base = Buffer.from(causes({ x: cause('smor') }));
    const ours = Buffer.from(causes({ x: cause('smör') }).replace('ö', '\u0000'));
    ours[ours.indexOf(0)] = 0xf6; // a cp1252 o-umlaut, invalid as UTF-8
    const theirs = Buffer.from(causes({ x: cause('smor'), y: cause('y') }));
    [base, ours, theirs].forEach((bytes, i) => writeFileSync(join(root, 'OAB'[i]), bytes));
    const child = spawnSync(
      process.execPath,
      [driver, ...['O', 'A', 'B'].map((name) => join(root, name)), ...MAP],
      { env, encoding: 'utf8' },
    );
    assert.equal(child.status, 1);
    const out = readFileSync(join(root, 'A'));
    assert.equal(out.includes(Buffer.from([0xf6])), true);
    assert.equal(out.includes(Buffer.from('�')), false);
    assert.equal(out.subarray(0, 13).toString(), '<<<<<<< ours\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a change against a removal is a conflict', () => {
  const base = causes({ x: cause('old'), y: cause('y') });
  conflict(
    resolve(base, causes({ x: cause('new'), y: cause('y') }), causes({ y: cause('y') }), MAP),
  );
  const listBase = doc([line('record-1-2026-11-01-1', '2026-11-01')]);
  conflict(resolve(listBase, doc([line('record-1-2026-11-01-1', '2026-11-02')]), doc([]), LIST));
});

test('an empty base is an empty container', () => {
  const merged = JSON.parse(clean('', causes({ b: cause('b') }), causes({ a: cause('a') }), MAP));
  assert.deepEqual(merged, {
    _comment: 'The root causes.',
    causes: { a: cause('a'), b: cause('b') },
  });
  const list = JSON.parse(
    clean(
      '',
      doc([line('record-2-2026-11-02-1', '2026-11-02')]),
      doc([line('record-1-2026-11-01-1', '2026-11-01')]),
      LIST,
    ),
  );
  assert.deepEqual(
    list.map((entry) => entry.id),
    ['record-1-2026-11-01-1', 'record-2-2026-11-02-1'],
  );
});

test('invalid JSON, a wrong shape or a duplicate id is a conflict with markers', () => {
  const base = causes({ x: cause('x') });
  conflict(resolve(base, '{"causes": {', causes({ x: cause('x'), y: cause('y') }), MAP));
  // Wrong shape: a list where the map is expected, a non-object entry, a missing container.
  conflict(resolve(base, doc({ causes: [] }), base, MAP));
  conflict(resolve(base, doc({ causes: { x: 'text' } }), base, MAP));
  conflict(resolve(base, doc({ _comment: 'no map' }), base, MAP));
  conflict(resolve(doc([]), doc({}), doc([]), LIST));
  // An entry with no string id, and a duplicate id.
  const one = line('record-1-2026-11-01-1', '2026-11-01');
  conflict(resolve(doc([]), doc([{ ...one, id: 7 }]), doc([]), LIST));
  conflict(resolve(doc([one]), doc([one, one]), doc([one]), LIST));
  // A missing driver argument is refused, not guessed.
  conflict(resolve(base, causes({ x: cause('x'), y: cause('y') }), base, []));
});

test('a no-op merge leaves the bytes unchanged, non-ASCII text and number text kept', () => {
  const text =
    '{\n  "_comment": "Grundorsaker – åäö",\n  "causes": {\n    "x": {\n      "kind": "page",\n' +
    '      "text": "Sidan säger två saker – höger",\n      "weight": 1.0\n    }\n  }\n}\n';
  const changed = text.replace('"weight": 1.0', '"weight": 1.0,\n      "plan": "7197"');
  assert.deepEqual(pick(resolve(text, text, text, MAP)), { status: 0, text });
  assert.deepEqual(pick(resolve(text, changed, text, MAP)), { status: 0, text: changed });
  assert.deepEqual(pick(resolve(text, text, changed, MAP)), { status: 0, text: changed });
  const list = doc([
    line('record-1-2026-11-01-1', '2026-11-01', { what: 'Ö – å', fee: 1.0 }),
  ]).replace('"fee": 1', '"fee": 1.0');
  assert.match(list, /"fee": 1\.0/);
  assert.deepEqual(pick(resolve(list, list, list, LIST)), { status: 0, text: list });
});

test('a changed _comment on one side wins; a different change on both sides conflicts', () => {
  const base = causes({ x: cause('x') }, 'old');
  const merged = JSON.parse(
    clean(
      base,
      causes({ x: cause('x') }, 'new'),
      causes({ x: cause('x'), y: cause('y') }, 'old'),
      MAP,
    ),
  );
  assert.equal(merged._comment, 'new');
  assert.deepEqual(Object.keys(merged), ['_comment', 'causes']);
  conflict(resolve(base, causes({ x: cause('x') }, 'one'), causes({ x: cause('x') }, 'two'), MAP));
});

test('a real git merge through both registered drivers completes with no conflict', () => {
  const root = mkdtempSync(join(tmpdir(), 'keyed-json-merge-'));
  const git = gitIn(root);
  try {
    initRepo(root);
    git('config', 'merge.causes-store.driver', `node "${driver}" %O %A %B causes`);
    git('config', 'merge.lines-store.driver', `node "${driver}" %O %A %B . id`);
    mkdirSync(join(root, 'data'));
    writeFileSync(
      join(root, '.gitattributes'),
      'data/causes.json merge=causes-store\ndata/lines.json merge=lines-store\n',
    );
    const write = (name, text) => writeFileSync(join(root, 'data', name), text);
    const baseLines = [
      line('record-1-2026-11-01-1', '2026-11-01'),
      line('record-2-2026-11-02-1', '2026-11-02'),
    ];
    write('causes.json', causes({ x: cause('x') }));
    write('lines.json', doc(baseLines));
    git('add', '.');
    git('commit', '-qm', 'base');
    git('branch', 'other');
    // Ours: a new cause and a new line, each appended at the end as the writers do.
    write('causes.json', causes({ x: cause('x'), 'scratch-cause-a': cause('a') }));
    write(
      'lines.json',
      doc([
        ...baseLines,
        line('record-3-2026-11-30-1', '2026-11-30', { cause: 'scratch-cause-a' }),
      ]),
    );
    git('commit', '-qam', 'ours');
    git('checkout', '-q', 'other');
    // Theirs: another new cause, and the first line closed.
    write('causes.json', causes({ x: cause('x'), 'scratch-cause-b': cause('b') }));
    write(
      'lines.json',
      doc([{ ...baseLines[0], closed: { date: '2026-12-01', how: 'fixed' } }, baseLines[1]]),
    );
    git('commit', '-qam', 'theirs');
    git('checkout', '-q', 'master');
    git('merge', '-q', '--no-edit', 'other');
    assert.equal(git('status', '--porcelain'), '');
    const merged = (name) => JSON.parse(readFileSync(join(root, 'data', name), 'utf8'));
    assert.deepEqual(Object.keys(merged('causes.json').causes), [
      'x',
      'scratch-cause-a',
      'scratch-cause-b',
    ]);
    assert.deepEqual(merged('lines.json'), [
      { ...baseLines[0], closed: { date: '2026-12-01', how: 'fixed' } },
      baseLines[1],
      line('record-3-2026-11-30-1', '2026-11-30', { cause: 'scratch-cause-a' }),
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
