// scripts/coord/render-store-meta-merge-driver.test.mjs (plan 5594)
// Name-paired tests for the new standalone driver, through argv, exit code and file bytes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const driver = fileURLToPath(new URL('./render-store-meta-merge-driver.mjs', import.meta.url));
const env = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
);
const dates = ['2026-10-29T12:00:00Z', '2026-10-30T12:00:00Z', '2026-11-01T12:00:00Z'];

function resolve(base, ours, theirs, childEnv = {}) {
  const root = mkdtempSync(join(tmpdir(), 'meta-driver-'));
  try {
    const paths = ['O', 'A', 'B'].map((name) => join(root, name));
    [base, ours, theirs].forEach((text, i) => writeFileSync(paths[i], text));
    const child = spawnSync(process.execPath, [driver, ...paths], {
      env: { ...env, ...childEnv },
      encoding: 'utf8',
    });
    assert.equal(child.error, undefined);
    return { status: child.status, text: readFileSync(paths[1], 'utf8') };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('last_seen takes the latest of all three timestamps, preserving a matching side exactly', () => {
  const texts = dates.map((last_seen) => JSON.stringify({ last_seen, priceHash: 'same' }, null, 4));
  assert.deepEqual(resolve(...texts), { status: 0, text: texts[2] });
  assert.deepEqual(resolve(texts[0], texts[2] + '\n', texts[1]), {
    status: 0,
    text: texts[2] + '\n',
  });
  assert.deepEqual(resolve(texts[2], texts[0], texts[1]), {
    status: 0,
    text: texts[2].replaceAll('    ', '  '),
  });
});

test('one priceHash edit wins in either direction, including exact side bytes', () => {
  const base = '{"priceHash":"old"}';
  const changed = '{ "priceHash": "new" }\n';
  assert.deepEqual(resolve(base, base, changed), { status: 0, text: changed });
  assert.deepEqual(resolve(base, changed, base), { status: 0, text: changed });
});

function assertConflict(result, ours, theirs) {
  assert.equal(result.status, 1);
  assert.match(result.text, /<<<<<<< ours/);
  assert.match(result.text, /=======/);
  assert.match(result.text, />>>>>>> theirs/);
  assert.ok(result.text.includes(ours), 'conflict must preserve our differing value');
  assert.ok(result.text.includes(theirs), 'conflict must preserve their differing value');
}

test('two different priceHash edits conflict with markers preserving both sides', () => {
  assertConflict(
    resolve('{"priceHash":"base"}', '{ "priceHash": "ours" }\n', '{"priceHash":"theirs"}'),
    '"ours"',
    '"theirs"',
  );
});

test('invalid JSON and non-object inputs conflict with markers preserving both sides', () => {
  for (const invalid of ['{bad', '[]', 'null', '1']) {
    for (let side = 0; side < 3; side++) {
      const texts = dates.map((last_seen) => JSON.stringify({ last_seen }));
      texts[side] = invalid;
      assertConflict(resolve(...texts), texts[1], texts[2]);
    }
  }
});

test('conflict leaves ours untouched when git merge-file cannot run', () => {
  const ours = '{"priceHash":"ours"}';
  assert.deepEqual(resolve('{"priceHash":"base"}', ours, '{"priceHash":"theirs"}', { PATH: '' }), {
    status: 1,
    text: ours,
  });
});

test('last_seen ignores legacy non-string values when ranking', () => {
  for (const invalid of [null, 42, true, {}, []]) {
    for (let side = 0; side < 3; side++) {
      const values = [...dates];
      values[side] = invalid;
      const result = resolve(...values.map((last_seen) => JSON.stringify({ last_seen })));
      assert.equal(result.status, 0);
      assert.equal(JSON.parse(result.text).last_seen, dates[side === 2 ? 1 : 2]);
    }
  }
  const absent = resolve('{}', '{"last_seen":null}', JSON.stringify({ last_seen: dates[2] }));
  assert.equal(absent.status, 0);
  assert.equal(JSON.parse(absent.text).last_seen, dates[2]);
});

test('last_seen uses ordinary three-way rules for all-non-string values', () => {
  assert.deepEqual(resolve('{"last_seen":null}', '{"last_seen":null}', '{}'), {
    status: 0,
    text: '{}',
  });
  assert.deepEqual(resolve('{}', '{"last_seen":null}', '{}'), {
    status: 0,
    text: '{"last_seen":null}',
  });
  assert.deepEqual(resolve('{"last_seen":42}', '{"last_seen":null}', '{"last_seen":null}'), {
    status: 0,
    text: '{"last_seen":null}',
  });
  assertConflict(
    resolve('{"last_seen":null}', '{"last_seen":42}', '{"last_seen":true}'),
    '42',
    'true',
  );
});

test('semantic capture_coverage conflict gets whole-file markers after a clean text merge', () => {
  const base = JSON.stringify(
    { capture_coverage: { first: 'base', middle: 'same', last: 'base' } },
    null,
    2,
  );
  const ours = base.replace('"first": "base"', '"first": "ours"');
  const theirs = base.replace('"last": "base"', '"last": "theirs"') + '\n';
  assert.deepEqual(resolve(base, ours, theirs), {
    status: 1,
    text: `<<<<<<< ours\n${ours}\n=======\n${theirs}>>>>>>> theirs\n`,
  });
});

test('empty or whitespace ancestor resolves last_seen-only add/add to the latest value', () => {
  const ours = JSON.stringify({ last_seen: dates[1] });
  const theirs = JSON.stringify({ last_seen: dates[2] });
  for (const base of ['', ' \n\t']) {
    assert.deepEqual(resolve(base, ours, theirs), { status: 0, text: theirs });
    assert.deepEqual(resolve(base, theirs, ours), { status: 0, text: theirs });
  }
});

test('empty or whitespace ancestor conflicts on differing non-last_seen add/add fields', () => {
  for (const base of ['', ' \n\t']) {
    assertConflict(
      resolve(base, '{"priceHash":"ours"}', '{"priceHash":"theirs"}'),
      '"ours"',
      '"theirs"',
    );
  }
});

test('last_seen ranks compact offsets and preserves the original winning string', () => {
  for (const offset of ['+0200', '+02:00', '-0200', '-02:00', 'Z']) {
    const ours = JSON.stringify({ last_seen: `2026-11-01T13:00:00${offset}` });
    assert.deepEqual(
      resolve(
        JSON.stringify({ last_seen: dates[0] }),
        ours,
        '{"last_seen":"2026-11-01T10:30:00Z"}',
      ),
      { status: 0, text: ours },
    );
  }
});

test('last_seen conflicts on any unparseable string even alongside parseable timestamps', () => {
  for (let side = 0; side < 3; side++) {
    const values = [...dates];
    values[side] = 'not a date';
    const texts = values.map((last_seen) => JSON.stringify({ last_seen }));
    assertConflict(resolve(...texts), texts[1], texts[2]);
  }
});

test('combined merge preserves Python float text in untouched scalar and nested array fields', () => {
  const base = `{"priceHash":"old","last_seen":"${dates[0]}","photographedShare":1.0,"bands":[[48.0,1068.0]]}`;
  const ours = base.replace('"old"', '"new"');
  const theirs = base.replace(dates[0], dates[2]);
  const result = resolve(base, ours, theirs);
  assert.equal(result.status, 0);
  assert.match(result.text, /"photographedShare": 1\.0,/);
  assert.match(result.text, /48\.0,/);
  assert.match(result.text, /1068\.0/);
  assert.deepEqual(JSON.parse(result.text), {
    priceHash: 'new',
    last_seen: dates[2],
    photographedShare: 1,
    bands: [[48, 1068]],
  });
});

test('last_seen ranks naive timestamps as UTC regardless of child timezone', () => {
  const values = ['2026-11-01T00:00:00Z', '2026-11-01T12:00:00', '2026-11-01T10:00:00Z'];
  const texts = values.map((last_seen) => JSON.stringify({ last_seen }));
  assert.deepEqual(resolve(...texts, { TZ: 'Asia/Tokyo' }), { status: 0, text: texts[1] });
});

test('nested tab_union changes, removals, arrays and key order survive a combined merge', () => {
  const base = { priceHash: 'old', removed: true, tab_union: { tabs: ['a'] } };
  const ours = { priceHash: 'new', tab_union: { tabs: ['a'] }, ours: 'å' };
  const theirs = { ...base, tab_union: { tabs: ['a', 'b'], nested: { ok: true } }, theirs: true };
  const expected = { priceHash: 'new', tab_union: theirs.tab_union, ours: 'å', theirs: true };
  for (const newline of ['', '\n']) {
    assert.deepEqual(
      resolve(JSON.stringify(base), JSON.stringify(ours) + newline, JSON.stringify(theirs)),
      {
        status: 0,
        text: JSON.stringify(expected, null, 2) + newline,
      },
    );
  }
  assertConflict(resolve('{"x":1}', '{}', '{"x":2}'), '{}', '2');
  assert.deepEqual(resolve('{"x":{"a":1,"b":2}}', '{"x":{"b":2,"a":1}}', '{}'), {
    status: 0,
    text: '{}',
  });
});

test('merge-tree uses the registered driver for last_seen-only branch differences', () => {
  const root = mkdtempSync(join(tmpdir(), 'meta-merge-tree-'));
  // git-init-env-ok: scratch Git commands scrub every inherited GIT_* variable.
  const git = (...args) =>
    execFileSync('git', ['-C', root, ...args], { env, encoding: 'utf8' }).trim();
  try {
    git('init', '-q', '-b', 'master');
    git('config', 'user.name', 'Fixture');
    git('config', 'user.email', 'fixture@example.test');
    // Exercise the prepare registration entrypoint, including its compatibility shim.
    // The whole folder, not a list of names: a new import once broke the list (plan 8317).
    const scripts = join(root, 'scripts', 'coord');
    cpSync(dirname(driver), scripts, {
      recursive: true,
      filter: (src) => !src.endsWith('.test.mjs'),
    });
    for (let i = 0; i < 2; i++)
      execFileSync(process.execPath, [join(scripts, 'ensure-wiki-merge-driver.mjs')], {
        cwd: root,
        env,
        encoding: 'utf8',
      });
    assert.equal(
      git('config', 'merge.render-store-meta.driver'),
      'node scripts/coord/render-store-meta-merge-driver.mjs %O %A %B',
    );
    assert.equal(
      git('config', 'merge.wiki-updated.driver'),
      'node scripts/coord/wiki-updated-merge-driver.mjs %O %A %B',
    );
    const attrs = readFileSync(join(root, '.git', 'info', 'attributes'), 'utf8');
    assert.equal(
      attrs.split('\n').filter((s) => s === 'wiki/**/*.md merge=wiki-updated').length,
      1,
    );
    const path = 'data/render-store/fixture/capture/_meta.json';
    mkdirSync(join(root, 'data/render-store/fixture/capture'), {
      recursive: true,
    });
    writeFileSync(
      join(root, '.gitattributes'),
      'data/render-store/**/_meta.json merge=render-store-meta\n',
    );
    const write = (last_seen) =>
      writeFileSync(join(root, path), JSON.stringify({ priceHash: 'same', last_seen }, null, 2));
    write(dates[0]);
    git('add', '.');
    git('commit', '-qm', 'base');
    git('branch', 'other');
    write(dates[1]);
    git('add', path);
    git('commit', '-qm', 'ours');
    git('checkout', '-q', 'other');
    write(dates[2]);
    git('add', path);
    git('commit', '-qm', 'theirs');
    const tree = git('merge-tree', '--write-tree', 'master', 'other');
    assert.deepEqual(JSON.parse(git('show', `${tree}:${path}`)), {
      priceHash: 'same',
      last_seen: dates[2],
    });
    const reverse = git('merge-tree', '--write-tree', 'other', 'master');
    assert.equal(reverse, tree);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Production-shaped hand-built fixture, following a production record's metadata field set (2026-11-01).
const capture = {
  structuralHash: 'page-hash',
  priceHash: 'price-hash',
  grammarVersion: 8,
  rendered_at: dates[0],
  first_seen: dates[0],
  last_seen: dates[0],
  source_url: 'https://fixture.test/prices',
  final_url: 'https://fixture.test/prices',
  screenshot_flags: ['images_incomplete'],
  images_incomplete_count: 5,
  image_wait_ms: 5050,
  http_status: 200,
  capture_coverage: {
    complete: true,
    obligations: 21,
    photographed: 21,
    named: 0,
    unexplained: [],
    missReasons: {},
    photographedShare: 1.0,
    amounts: [15.5, 67],
    regions: [{ top: 0, bottom: 7398 }],
    frame: { nativeWidth: 1280, nativeHeight: 7939 },
    sightings: [
      {
        renderedAt: dates[0],
        viewport: { width: 1280, height: 7398 },
        fontsReady: true,
        settleMs: 853,
      },
    ],
  },
};
test('production re-renders choose later whole record, union sightings and preserve earliest first_seen symmetrically', () => {
  const older = {
    ...capture,
    rendered_at: dates[1],
    first_seen: dates[1],
    last_seen: dates[2],
    capture_coverage: {
      ...capture.capture_coverage,
      sightings: [
        ...capture.capture_coverage.sightings,
        { renderedAt: dates[1] },
        { note: 'untimed-a' },
      ],
    },
  };
  const newer = {
    ...capture,
    rendered_at: dates[2],
    first_seen: dates[2],
    last_seen: dates[1],
    image_wait_ms: 1000,
    images_incomplete_count: 0,
    screenshot_flags: [],
    capture_coverage: {
      complete: false,
      sightings: [
        { renderedAt: dates[2] },
        ...capture.capture_coverage.sightings,
        { note: 'untimed-b' },
      ],
    },
  };
  const expected = {
    ...newer,
    first_seen: dates[0],
    last_seen: dates[2],
    capture_coverage: {
      ...newer.capture_coverage,
      sightings: [
        capture.capture_coverage.sightings[0],
        { renderedAt: dates[1] },
        { renderedAt: dates[2] },
        { note: 'untimed-a' },
        { note: 'untimed-b' },
      ],
    },
  };
  for (const [a, b] of [
    [older, newer],
    [newer, older],
  ]) {
    const result = resolve(...[capture, a, b].map(JSON.stringify));
    assert.equal(result.status, 0);
    assert.deepEqual(JSON.parse(result.text), expected);
  }
  const added = resolve('', JSON.stringify(older), JSON.stringify(newer));
  assert.equal(added.status, 0);
  assert.equal(JSON.parse(added.text).first_seen, dates[1]);
});
test('equal or missing/unparseable rendered_at leaves production field conflicts unresolved', () => {
  for (const stamp of [dates[1], undefined, 'bad']) {
    const a = { ...capture, rendered_at: dates[1], image_wait_ms: 100 };
    const b = { ...capture, rendered_at: stamp, image_wait_ms: 200 };
    const result = resolve(...[capture, a, b].map(JSON.stringify));
    assertConflict(result, '100', '200');
  }
});
test('last_seen-only bump against re-render retains newer render and latest sighting timestamp', () => {
  const bumped = { ...capture, last_seen: dates[2] };
  const rendered = { ...capture, rendered_at: dates[1], image_wait_ms: 100, last_seen: dates[1] };
  for (const [a, b] of [
    [bumped, rendered],
    [rendered, bumped],
  ]) {
    const result = resolve(...[capture, a, b].map(JSON.stringify));
    assert.equal(result.status, 0);
    assert.deepEqual(JSON.parse(result.text), { ...rendered, last_seen: dates[2] });
  }
});
test('re-render ranking uses UTC/compact offsets and does not invent coverage on the winner', () => {
  const older = { ...capture, rendered_at: '2026-11-01T10:00:00', first_seen: 'bad' };
  const newer = {
    ...capture,
    rendered_at: '2026-11-01T13:00:00+0200',
    first_seen: '2026-10-01T10:00:00',
    image_wait_ms: 200,
  };
  delete newer.capture_coverage;
  for (const [a, b] of [
    [older, newer],
    [newer, older],
  ]) {
    const result = resolve(JSON.stringify(capture), JSON.stringify(a), JSON.stringify(b), {
      TZ: 'Asia/Tokyo',
    });
    assert.equal(result.status, 0);
    assert.deepEqual(JSON.parse(result.text), newer);
  }
});

test('abbreviated last_seen strings conflict on either side', () => {
  const valid = JSON.stringify({ last_seen: dates[1] });
  const invalid = JSON.stringify({ last_seen: '2027' });
  for (const [a, b] of [
    [valid, invalid],
    [invalid, valid],
  ])
    assertConflict(resolve('{}', a, b), a, b);
});
test('impossible calendar rendered_at cannot select a re-render winner', () => {
  const valid = { ...capture, rendered_at: '2027-03-01T00:00:00Z', image_wait_ms: 100 };
  const invalid = { ...capture, rendered_at: '2027-02-30T00:00:00Z', image_wait_ms: 200 };
  for (const [a, b] of [
    [valid, invalid],
    [invalid, valid],
  ])
    assertConflict(resolve(...[capture, a, b].map(JSON.stringify)), '100', '200');
});

const sighting = (renderedAt, extra = {}) => ({ renderedAt, ...extra });
const seen = [sighting(dates[0]), sighting(dates[1]), sighting(dates[2])];
// The stored text of one visit record; the coverage numbers keep their float spelling.
const visit = (last_seen, sightings, coverage = '"photographedShare":1.0') =>
  `{"priceHash":"same","rendered_at":"${dates[0]}","last_seen":"${last_seen}",` +
  `"capture_coverage":{${coverage},"sightings":${JSON.stringify(sightings)}}}`;

test('two visits to one unchanged render join their sightings, in either direction', () => {
  const base = visit(dates[0], [seen[0]]);
  const ours = visit(dates[1], [seen[0], seen[1]]);
  const theirs = visit(dates[2], [seen[0], seen[2]]);
  for (const ancestor of [base, '']) {
    for (const [a, b] of [
      [ours, theirs],
      [theirs, ours],
    ]) {
      const result = resolve(ancestor, a, b);
      assert.equal(result.status, 0, result.text);
      const merged = JSON.parse(result.text);
      assert.deepEqual(merged.capture_coverage.sightings, seen);
      assert.equal(merged.last_seen, dates[2]);
      assert.match(result.text, /"photographedShare": 1\.0,/);
    }
  }
});

test('a visit join stops on differing coverage, broken history or a rewritten past', () => {
  const base = visit(dates[0], [seen[0]]);
  const ours = visit(dates[1], [seen[0], seen[1]]);
  const theirs = visit(dates[2], [seen[0], seen[2]]);
  const bad = {
    'other coverage field': visit(dates[2], [seen[0], seen[2]], '"photographedShare":0.5'),
    'other number text': visit(dates[2], [seen[0], seen[2]], '"photographedShare":1'),
    'list is not a list': visit(dates[2], 'none'),
    'entry is not an object': visit(dates[2], [seen[0], 7]),
    'unreadable visit time': visit(dates[2], [seen[0], sighting('bad')]),
    'base visit removed': visit(dates[2], [seen[2]]),
    'base visit rewritten': visit(dates[2], [sighting(dates[0], { settleMs: 1 }), seen[2]]),
    'list removed': theirs.replace(/,"sightings":.*\]\}\}$/, '}}'),
    'coverage removed': theirs.replace(/,"capture_coverage":.*$/, '}'),
    'other render instant': theirs.replace(`"rendered_at":"${dates[0]}"`, '"rendered_at":"bad"'),
  };
  for (const [name, side] of Object.entries(bad)) {
    for (const [a, b] of [
      [ours, side],
      [side, ours],
    ]) {
      const result = resolve(base, a, b);
      assert.equal(result.status, 1, name);
      assert.match(result.text, /<<<<<<< ours/, name);
    }
  }
  // Without a readable render instant on both sides there is no proof of one render.
  const unstamped = (text) => text.replace(`"rendered_at":"${dates[0]}",`, '');
  assert.equal(resolve(...[base, ours, theirs].map(unstamped)).status, 1);
});

// A full history, as the writers keep it: they append and drop the oldest.
const at = (day) => sighting(`2026-11-${String(day).padStart(2, '0')}T12:00:00Z`);
const full = Array.from({ length: 10 }, (_, i) => at(i + 1));
const appended = (list, ...added) => [...list, ...added].slice(-list.length);

function joined(base, ours, theirs) {
  const result = resolve(base, ours, theirs);
  assert.equal(result.status, 0, result.text);
  return JSON.parse(result.text).capture_coverage.sightings;
}

test('visits join when each side dropped the oldest of a full history', () => {
  const base = visit(dates[0], full);
  for (const [added, others, expected] of [
    [[at(11)], [at(12)], [...full.slice(1), at(11), at(12)]],
    // The side that added one still holds the second oldest.
    [[at(11), at(13)], [at(12)], [...full.slice(1), at(11), at(12), at(13)]],
    [
      [at(11), at(13)],
      [at(12), at(14)],
      [...full.slice(2), at(11), at(12), at(13), at(14)],
    ],
  ]) {
    const ours = visit(dates[1], appended(full, ...added));
    const theirs = visit(dates[2], appended(full, ...others));
    for (const [a, b] of [
      [ours, theirs],
      [theirs, ours],
    ])
      assert.deepEqual(joined(base, a, b), expected.slice(-full.length));
  }
});

test('a joined full history stays joinable at the next pair of visits', () => {
  const pair = (base, x, y) => [appended(base, at(x)), appended(base, at(y))];
  let base = full;
  for (const [x, y] of [
    [11, 12],
    [13, 14],
  ]) {
    const [a, b] = pair(base, x, y);
    base = joined(visit(dates[0], base), visit(dates[1], a), visit(dates[2], b));
    assert.equal(base.length, full.length);
    assert.deepEqual(base.slice(-2), [at(x), at(y)]);
  }
});

test('a full join drops the visit written first, timed or not', () => {
  const untimed = sighting(null, { structuralHash: 'untimed' });
  const full10 = [at(1), untimed, ...full.slice(1, 9)];
  const base = visit(dates[0], full10);
  const ours = visit(dates[1], appended(full10, at(20)));
  const theirs = visit(dates[2], appended(full10, at(21)));
  for (const [a, b] of [
    [ours, theirs],
    [theirs, ours],
  ])
    assert.deepEqual(joined(base, a, b), [...full.slice(1, 9), at(20), at(21)]);
});

test('more added visits than the list holds join by time, and stop when one has no time', () => {
  const base = visit(dates[0], full);
  const six = (from) => Array.from({ length: 6 }, (_, i) => at(from + i));
  const theirs = visit(dates[2], appended(full, ...six(21)));
  const timed = visit(dates[1], appended(full, ...six(11)));
  const untimed = visit(dates[1], appended(full, sighting(null), ...six(12).slice(1)));
  assert.deepEqual(joined(base, timed, theirs), [...six(11).slice(2), ...six(21)]);
  for (const [a, b] of [
    [untimed, theirs],
    [theirs, untimed],
  ])
    assert.equal(resolve(base, a, b).status, 1);
});

test('a visit join stops on any loss but the oldest of a list kept at its length', () => {
  const base = visit(dates[0], full);
  const ours = visit(dates[1], appended(full, at(11)));
  const bad = {
    'middle sighting lost': [...full.slice(0, 4), ...full.slice(5), at(12)],
    'oldest lost, list shorter': full.slice(1),
    'two oldest lost, list shorter': [...full.slice(2), at(12)],
    'newest sighting lost': [...full.slice(0, 9), at(12)],
    'whole history replaced': full.map((_, i) => at(i + 15)),
  };
  for (const [name, list] of Object.entries(bad)) {
    const side = visit(dates[2], list);
    for (const [a, b] of [
      [ours, side],
      [side, ours],
    ])
      assert.equal(resolve(base, a, b).status, 1, name);
  }
});

test('sightings with a null render time join once each and sort last', () => {
  const untimed = (structuralHash) => sighting(null, { structuralHash });
  const base = visit(dates[0], [seen[0], untimed('base')]);
  const ours = visit(dates[1], [seen[0], untimed('base'), untimed('ours')]);
  const theirs = visit(dates[2], [seen[0], untimed('base'), seen[2]]);
  for (const ancestor of [base, '']) {
    assert.deepEqual(joined(ancestor, ours, theirs), [
      seen[0],
      seen[2],
      untimed('base'),
      untimed('ours'),
    ]);
    assert.deepEqual(joined(ancestor, theirs, ours), [
      seen[0],
      seen[2],
      untimed('base'),
      untimed('ours'),
    ]);
  }
});
