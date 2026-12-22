// Name-pair tests for the genuinely new copy-refresh merge driver (plan 8138). Every merge runs
// in a temporary git repo that registers the driver by absolute path; no repo data is written.
import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanGitEnv } from '../test-helpers/clean-git-env.mjs';
import { loadCoordConfig } from './coord-config.mjs';
import {
  COPY_REFRESH_DRIVER_COMMAND,
  copyOnlyChange,
  matchCopyRefreshPath,
  mergeCopyRefresh,
  readCopyRefreshDoc,
} from './copy-refresh-merge-driver.mjs';

const driver = fileURLToPath(new URL('./copy-refresh-merge-driver.mjs', import.meta.url));
const repoRoot = join(dirname(driver), '..', '..');
const env = cleanGitEnv();
const SPEC = loadCoordConfig(repoRoot).land.copyRefresh;
const SETS = 'backend/data/page-sets';
const ITEM = 'clinic-004'; // project-word-ok: the real copyRefresh spec's pathPattern only matches paths named with the project's record noun
const OTHER_ITEM = 'clinic-005'; // project-word-ok: a second path the real spec's pathPattern matches
const THIRD_ITEM = 'clinic-009'; // project-word-ok: a third path the real spec's pathPattern matches
const ID_FIELD = 'clinicId'; // project-word-ok: the real spec's identity field, which the real page-reader harness also reads
const STORE = 'backend/data/price-pipeline/render-store'; // project-word-ok: the audit script and page-reader harness read the real store layout
const PATH = `${SETS}/SE/${ITEM}.json`;
const ATTRIBUTE =
  'backend/data/page-sets/[A-Z][A-Z]/clinic-[0-9]*.json merge=page-set-copy-refresh\n'; // project-word-ok: mirrors the real .gitattributes line
const TIMEOUT = 60_000; // one git merge with a node driver takes well under a second; this is a hang backstop

const hex = (n) => createHash('sha256').update(`copy ${n}`).digest('hex');
const canon = (doc) => `${JSON.stringify(doc, null, 2)}\n`;
const clone = (value) => JSON.parse(JSON.stringify(value));

// A trimmed copy of the shape of a real SE page set (finder layout), with Swedish text.
function baseDoc() {
  const row = (slug, kinds, n) => ({
    url: `https://klinik.test/${slug}/`,
    finalUrl: `https://klinik.test/${slug}/`,
    kinds,
    reasons: ['manual', 'menu_link', 'model_kinds'],
    chain_level: false,
    textSha256: hex(n),
    engine: 'playwright',
    renderedAt: `2026-11-16T04:43:1${n}.835952+00:00`,
    tagSource: 'model',
  });
  return {
    [ID_FIELD]: ITEM,
    country: 'SE',
    siteUrl: 'https://klinik.test/',
    section: '/hitta-klinik/stockholm/gårdets-djurklinik',
    foundAt: '2026-11-16T04:48:43.794414+00:00',
    codeDigest: hex('digest'),
    pages: [
      row('', ['homepage', 'hours'], 0),
      row('priser', ['services'], 1),
      row('kontakt', ['contact'], 2),
      { ...row('akut', ['jour'], 3), textSha256: null, renderedAt: null },
    ],
    refused: [],
    notes: ['Personal på ålder: Öppet för äldre djur'],
    schema: 'page-set-v1',
    staff: [{ url: 'https://klinik.test/team/', name: 'Åsa Öberg', role: 'Veterinär' }],
    movedTo: null,
    priceSearch: { visited: 3 },
  };
}

const pair = (n, at) => ({ textSha256: hex(n), renderedAt: at });
function withPair(doc, index, evidence) {
  const copy = clone(doc);
  Object.assign(copy.pages[index], evidence);
  return copy;
}

// ---- temporary repos and real merges -------------------------------------------------------

function git(dir, ...args) {
  const run = spawnSync(
    'git',
    [
      '-C',
      dir,
      '-c',
      'user.email=t@t.t',
      '-c',
      'user.name=t',
      '-c',
      'core.hooksPath=',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'core.autocrlf=false',
      ...args,
    ],
    { encoding: 'utf8', env, timeout: TIMEOUT },
  );
  assert.equal(run.error, undefined);
  return { status: run.status, stdout: run.stdout.trim(), stderr: run.stderr };
}
const must = (dir, ...args) => {
  const run = git(dir, ...args);
  assert.equal(run.status, 0, `${args.join(' ')}: ${run.stderr}${run.stdout}`);
  return run.stdout;
};

function makeRepo(extraFiles = {}, { config = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'copy-refresh-'));
  must(dir, 'init', '-q', '-b', 'master');
  must(dir, 'config', 'merge.page-set-copy-refresh.driver', `node ${driver} %O %A %B %P`);
  writeFileSync(join(dir, '.gitattributes'), ATTRIBUTE);
  if (config)
    writeFileSync(join(dir, 'coord.config.json'), JSON.stringify({ land: { copyRefresh: SPEC } }));
  for (const [path, text] of Object.entries(extraFiles)) put(dir, path, text);
  return dir;
}
function put(dir, path, text) {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}
function commit(dir, message) {
  must(dir, 'add', '-A');
  must(dir, 'commit', '-q', '--allow-empty', '-m', message);
}

// Build master(base), a(ours), b(theirs); `base` null means the file is added on both sides.
function threeBranches(base, ours, theirs, path = PATH, dir = makeRepo()) {
  put(dir, 'README', 'x\n');
  if (base !== null) put(dir, path, base);
  commit(dir, 'base');
  for (const [branch, text] of [
    ['a', ours],
    ['b', theirs],
  ]) {
    must(dir, 'checkout', '-q', '-b', branch, 'master');
    put(dir, path, text);
    commit(dir, branch);
  }
  return dir;
}

// Merge b into a and a into b with `git merge`, and the land's merge-tree path.
function merges(dir, path = PATH) {
  const results = {};
  for (const [name, into, from] of [
    ['ab', 'a', 'b'],
    ['ba', 'b', 'a'],
  ]) {
    must(dir, 'checkout', '-q', '--detach', into);
    const run = git(dir, 'merge', '--no-edit', from);
    results[name] = {
      status: run.status,
      text: readFileSync(join(dir, path), 'utf8'),
      stderr: run.stderr,
    };
    if (run.status === 0) must(dir, 'reset', '-q', '--hard');
    else must(dir, 'merge', '--abort');
  }
  const tree = git(dir, 'merge-tree', '--write-tree', 'a', 'b');
  const oid = tree.stdout.split('\n')[0];
  const shown = git(dir, 'show', `${oid}:${path}`);
  results.tree = {
    status: tree.status,
    text: shown.status === 0 ? git(dir, 'cat-file', 'blob', `${oid}:${path}`).stdout : '',
  };
  return results;
}

function scenario(base, ours, theirs, path = PATH) {
  const dir = threeBranches(base, ours, theirs, path);
  try {
    return merges(dir, path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function assertMerged(result, expected) {
  for (const name of ['ab', 'ba']) {
    assert.equal(result[name].status, 0, `${name}: ${result[name].stderr}`);
    assert.equal(result[name].text, expected, name);
  }
  assert.equal(result.tree.status, 0);
  assert.equal(
    result.tree.text,
    expected.replace(/\n$/, ''),
    'merge-tree (trailing newline trimmed by the runner)',
  );
}

function assertConflict(result, ours, theirs) {
  for (const name of ['ab', 'ba']) {
    const [x, y] = name === 'ab' ? [ours, theirs] : [theirs, ours];
    assert.notEqual(result[name].status, 0, name);
    const text = result[name].text;
    assert.ok(text.startsWith('<<<<<<< ours\n'), `${name} markers: ${text.slice(0, 40)}`);
    assert.ok(text.endsWith('>>>>>>> theirs\n'));
    assert.equal(text, `<<<<<<< ours\n${terminated(x)}=======\n${terminated(y)}>>>>>>> theirs\n`);
  }
  assert.notEqual(result.tree.status, 0, 'merge-tree must report the conflict');
}
const terminated = (text) => (text && !text.endsWith('\n') ? `${text}\n` : text);

// ---- git merge behaviour -------------------------------------------------------------------

test('disjoint copy updates on the two branches combine, in both directions and in merge-tree', () => {
  const base = baseDoc();
  const ours = withPair(base, 0, pair(10, '2026-12-01T10:00:00.123456+00:00'));
  const theirs = withPair(base, 2, pair(12, '2026-12-02T10:00:00.654321+00:00'));
  const expected = withPair(ours, 2, pair(12, '2026-12-02T10:00:00.654321+00:00'));
  assertMerged(scenario(canon(base), canon(ours), canon(theirs)), canon(expected));
});

test('an identical new pair on both branches is kept once, and unrelated fields stay byte for byte', () => {
  const base = baseDoc();
  const both = withPair(base, 1, pair(11, '2026-12-01T10:00:00.000001+00:00'));
  const ours = withPair(both, 0, pair(10, '2026-12-01T09:00:00.000001+00:00'));
  const expected = canon(ours);
  const merged = scenario(canon(base), canon(ours), canon(both));
  assertMerged(merged, expected);
  assert.ok(merged.ab.text.includes('Personal på ålder: Öppet för äldre djur'));
  assert.equal(merged.ab.text.split(hex(11)).length - 1, 1);
  assert.ok(merged.ab.text.includes('"name": "Åsa Öberg"'));
});

test('null evidence moves to a pair on one branch while the other refreshes another row', () => {
  const base = baseDoc();
  const ours = withPair(base, 3, pair(13, '2026-12-03T00:00:00+00:00'));
  const theirs = withPair(base, 0, pair(10, null));
  const expected = withPair(ours, 0, pair(10, null));
  assertMerged(scenario(canon(base), canon(ours), canon(theirs)), canon(expected));
  // And back to null on one side.
  const nulled = withPair(base, 1, { textSha256: null, renderedAt: null });
  assertMerged(
    scenario(canon(base), canon(nulled), canon(theirs)),
    canon(withPair(nulled, 0, pair(10, null))),
  );
});

test('a change on only one branch needs no driver and comes through unchanged', () => {
  const base = baseDoc();
  const changed = withPair(base, 0, pair(10, '2026-12-01T10:00:00.835952+00:00'));
  assertMerged(scenario(canon(base), canon(changed), canon(base)), canon(changed));
  assertMerged(scenario(canon(base), canon(base), canon(changed)), canon(changed));
});

test('timestamps are compared as text: an equal instant spelled differently is a conflict', () => {
  const base = baseDoc();
  const ours = withPair(base, 0, pair(10, '2026-11-16T04:43:14.835952+00:00'));
  const theirs = withPair(base, 0, pair(10, '2026-11-16T04:43:14.835952000+00:00'));
  assertConflict(scenario(canon(base), canon(ours), canon(theirs)), canon(ours), canon(theirs));
  // The same microsecond text on both sides is one value.
  const same = withPair(base, 0, pair(10, '2026-11-16T04:43:14.835952+00:00'));
  assertMerged(scenario(canon(base), canon(ours), canon(same)), canon(ours));
});

// A competing or out-of-contract change on one side with a copy refresh on the other.
function conflictCase(mutate, { otherRefresh = true } = {}) {
  const base = baseDoc();
  const ours = mutate(clone(base));
  const theirs = otherRefresh ? withPair(base, 2, pair(12, '2026-12-02T10:00:00+00:00')) : base;
  // `ours` text may be deliberately non-canonical; mutate returns a doc or a string.
  const oursText = typeof ours === 'string' ? ours : canon(ours);
  assertConflict(scenario(canon(base), oursText, canon(theirs)), oursText, canon(theirs));
}

test('distinct changes to one pair conflict as whole files', () => {
  const base = baseDoc();
  const ours = withPair(base, 0, pair(10, '2026-12-01T10:00:00+00:00'));
  const theirs = withPair(base, 0, pair(20, '2026-12-05T10:00:00+00:00')); // a later timestamp never wins
  assertConflict(scenario(canon(base), canon(ours), canon(theirs)), canon(ours), canon(theirs));
  const sameHash = withPair(base, 0, {
    textSha256: hex(10),
    renderedAt: '2026-12-09T10:00:00+00:00',
  });
  assertConflict(scenario(canon(base), canon(ours), canon(sameHash)), canon(ours), canon(sameHash));
});

test('reordered pages, a missing page and a new page conflict', () => {
  conflictCase((doc) => {
    [doc.pages[0], doc.pages[1]] = [doc.pages[1], doc.pages[0]];
    return doc;
  });
  conflictCase((doc) => {
    doc.pages.splice(1, 1);
    return doc;
  });
  conflictCase((doc) => {
    doc.pages.push({ ...doc.pages[0], url: 'https://klinik.test/ny/' });
    return doc;
  });
});

test('staff, tags, kinds, a manual reason, priceSearch and other top-level changes conflict', () => {
  conflictCase((doc) => {
    doc.staff.push({ url: 'https://klinik.test/team/', name: 'Nils Ek', role: 'Sköterska' });
    return doc;
  });
  conflictCase((doc) => {
    doc.pages[0].kinds = ['homepage'];
    return doc;
  });
  conflictCase((doc) => {
    doc.pages[1].tagSource = 'fallback';
    return doc;
  });
  conflictCase((doc) => {
    doc.pages[0].reasons = doc.pages[0].reasons.filter((reason) => reason !== 'manual');
    return doc;
  });
  conflictCase((doc) => {
    doc.priceSearch = { visited: 4 };
    return doc;
  });
  conflictCase((doc) => {
    doc.foundAt = '2026-12-01T00:00:00.000000+00:00';
    return doc;
  });
});

test('an incomplete or social replacement of a row conflicts even when its evidence also changed', () => {
  conflictCase((doc) => {
    doc.pages[1] = { url: doc.pages[1].url, ...pair(30, '2026-12-01T10:00:00+00:00') };
    return doc;
  });
  conflictCase((doc) => {
    doc.pages[2] = {
      ...doc.pages[2],
      url: 'https://facebook.test/klinik',
      engine: 'social',
      ...pair(31, '2026-12-01T10:00:00+00:00'),
    };
    return doc;
  });
  conflictCase((doc) => {
    Object.assign(doc.pages[0], pair(32, '2026-12-01T10:00:00+00:00'), { engine: 'firecrawl' });
    return doc;
  });
});

test('malformed JSON, non-canonical formatting and bad evidence values conflict', () => {
  conflictCase(() => `{ "${ID_FIELD}": "${ITEM}", `);
  conflictCase((doc) => JSON.stringify(doc)); // compact, not the canonical layout
  conflictCase((doc) => canon(doc).replace(/\n$/, '')); // no final newline
  conflictCase((doc) => {
    doc.pages[0].textSha256 = 'ABC';
    return doc;
  });
  conflictCase((doc) => {
    doc.pages[0].renderedAt = 17;
    return doc;
  });
  conflictCase((doc) => {
    doc.pages.push({ ...doc.pages[0] }); // a duplicate url
    return doc;
  });
});

test('a path or identity mismatch conflicts, and add/add without a base conflicts', () => {
  const base = baseDoc();
  const ours = withPair(base, 0, pair(10, '2026-12-01T10:00:00+00:00'));
  const theirs = withPair(base, 2, pair(12, '2026-12-02T10:00:00+00:00'));
  // The document says it is the first item but sits at another item's path.
  const other = `${SETS}/SE/${OTHER_ITEM}.json`;
  assertConflict(
    scenario(canon(base), canon(ours), canon(theirs), other),
    canon(ours),
    canon(theirs),
  );
  const norway = { ...base, country: 'NO' };
  const norwayOurs = withPair(norway, 0, pair(10, '2026-12-01T10:00:00+00:00'));
  const norwayTheirs = withPair(norway, 2, pair(12, '2026-12-02T10:00:00+00:00'));
  assertConflict(
    scenario(canon(norway), canon(norwayOurs), canon(norwayTheirs)),
    canon(norwayOurs),
    canon(norwayTheirs),
  );
  assertConflict(scenario(null, canon(ours), canon(theirs)), canon(ours), canon(theirs));
});

test('a missing coord.config.json copyRefresh spec conflicts instead of falling back to a line merge', () => {
  const base = baseDoc();
  const ours = withPair(base, 0, pair(10, '2026-12-01T10:00:00+00:00'));
  const theirs = withPair(base, 2, pair(12, '2026-12-02T10:00:00+00:00'));
  const dir = threeBranches(
    canon(base),
    canon(ours),
    canon(theirs),
    PATH,
    makeRepo({}, { config: false }),
  );
  try {
    assertConflict(merges(dir), canon(ours), canon(theirs));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- pure functions ------------------------------------------------------------------------

test('matchCopyRefreshPath reads the country and id groups and refuses other paths', () => {
  assert.deepEqual(matchCopyRefreshPath(PATH, SPEC), { country: 'SE', id: ITEM });
  for (const bad of [
    `${SETS}/SE/${ITEM}.json.bak`,
    `${SETS}/se/${ITEM}.json`,
    `x/${SETS}/SE/${ITEM}.json`,
    `${SETS}/SE/other.json`,
    null,
  ]) {
    assert.equal(matchCopyRefreshPath(bad, SPEC), null, String(bad));
  }
});

test('copyOnlyChange counts rows whose evidence pair changed and never throws', () => {
  const base = baseDoc();
  const side = withPair(
    withPair(base, 0, pair(10, '2026-12-01T10:00:00+00:00')),
    3,
    pair(13, '2026-12-01T11:00:00+00:00'),
  );
  assert.deepEqual(copyOnlyChange(canon(base), canon(side), PATH, SPEC), {
    ok: true,
    changedRows: 2,
  });
  assert.deepEqual(copyOnlyChange(canon(base), canon(base), PATH, SPEC), {
    ok: true,
    changedRows: 0,
  });
  const noKey = clone(base);
  delete noKey.pages[0].renderedAt;
  const absent = copyOnlyChange(canon(base), canon(noKey), PATH, SPEC);
  assert.deepEqual(absent, { ok: true, changedRows: 1 }, 'a missing evidence key is its own value');
  for (const [a, b] of [
    ['', canon(base)],
    [canon(base), '{'],
    [canon(base), null],
    [undefined, undefined],
  ]) {
    const result = copyOnlyChange(a, b, PATH, SPEC);
    assert.equal(result.ok, false);
    assert.equal(typeof result.reason, 'string');
  }
  const moved = clone(base);
  moved.pages[0].kinds.push('about');
  assert.match(
    copyOnlyChange(canon(base), canon(moved), PATH, SPEC).reason,
    /changed outside textSha256 and renderedAt/,
  );
});

test('mergeCopyRefresh takes whole rows from the side that changed them and never throws', () => {
  const base = baseDoc();
  const ours = withPair(base, 0, pair(10, '2026-12-01T10:00:00+00:00'));
  const theirs = withPair(base, 1, pair(11, '2026-12-01T09:00:00+00:00'));
  const merged = mergeCopyRefresh(canon(base), canon(ours), canon(theirs), PATH, SPEC);
  assert.equal(merged.ok, true);
  assert.equal(merged.text, canon(withPair(ours, 1, pair(11, '2026-12-01T09:00:00+00:00'))));
  assert.match(
    mergeCopyRefresh('', canon(ours), canon(theirs), PATH, SPEC).reason,
    /no usable merge base/,
  );
  assert.match(
    mergeCopyRefresh(
      canon(base),
      canon(withPair(base, 0, pair(20, 'x'))),
      canon(withPair(base, 0, pair(21, 'y'))),
      PATH,
      SPEC,
    ).reason,
    /evidence changed differently on both sides/,
  );
  assert.equal(mergeCopyRefresh(null, null, null, null, SPEC).ok, false);
});

test('readCopyRefreshDoc is strict about its input', () => {
  const base = baseDoc();
  assert.equal(readCopyRefreshDoc(canon(base), PATH, SPEC)[ID_FIELD], ITEM);
  const bad = (text, pattern, path = PATH) =>
    assert.throws(() => readCopyRefreshDoc(text, path, SPEC), pattern);
  bad(canon([]), /not a JSON object/);
  bad(canon({ ...base, pages: {} }), /pages is not a list/);
  bad(canon({ ...base, pages: [1] }), /not an object/);
  bad(canon({ ...base, pages: [{ url: '' }] }), /has no url/);
  bad(JSON.stringify(base), /canonical/);
  bad(canon(base), /do not match/, `${SETS}/SE/${THIRD_ITEM}.json`);
  // Number text is kept: 1.0 round-trips only when written as 1.0.
  const withNumber = `${canon(base).replace('"visited": 3', '"visited": 3.0')}`;
  assert.equal(readCopyRefreshDoc(withNumber, PATH, SPEC).priceSearch.visited.rawJSON, '3.0');
});

// ---- the real page sets --------------------------------------------------------------------

test('the real page sets are canonical: every one is read by the strict reader', () => {
  const root = join(repoRoot, 'backend', 'data', 'page-sets');
  const offenders = [];
  let checked = 0;
  for (const country of readdirSync(root)) {
    for (const file of readdirSync(join(root, country))) {
      const rel = `backend/data/page-sets/${country}/${file}`;
      try {
        readCopyRefreshDoc(readFileSync(join(repoRoot, rel), 'utf8'), rel, SPEC);
        checked += 1;
      } catch (error) {
        offenders.push(`${rel}: ${error.message}`);
      }
    }
  }
  assert.deepEqual(offenders.slice(0, 10), []);
  assert.ok(checked > 0, 'non-vacuity: at least one page set was read');
});

// ---- A2: stored copies of a merged result --------------------------------------------------

const HARNESS = `
import json, sys
from pathlib import Path
w, root = sys.argv[1], sys.argv[2]
sys.path.insert(0, w + '/backend/scripts/page-reader')
import lib_page_reader as reader
manifest = reader.load_page_set('${ITEM}', 'SE', root + '/${SETS}')
import lib_artefacts
store_root = Path(root + '/${STORE}')
lib_artefacts.STORE_ROOT = store_root  # the store's own index reads use this root, as test_page_reader does
store = reader.LocalStore(store_root)
print(json.dumps([{'url': p.url, 'sha': p.sha, 'by': p.resolved_by, 'why': p.missing_reason} for p in reader.load_pages(manifest, store)]))
`;
const sha = (text) => createHash('sha256').update(text).digest('hex');
const html = (url, version) => `<p>Sida ${url} version ${version} på svenska</p>`;

// One stored copy folder of the render store: the page text and its meta.
function copy(dir, url, version, renderedAt) {
  const text = html(url, version);
  const folder = join(`${STORE}/${ITEM}/playwright`, sha(text));
  put(dir, join(folder, 'html.html'), text);
  put(
    dir,
    join(folder, '_meta.json'),
    JSON.stringify({
      source_url: url,
      final_url: url,
      rendered_at: renderedAt,
      last_seen: renderedAt,
    }),
  );
  return { sha: sha(text), folder };
}

test('a merged page set resolves to the new copies of both changed rows (audit --staged and load_pages)', () => {
  const T0 = '2026-11-16T04:43:10.000001+00:00';
  const T1 = '2026-12-01T10:00:00.123456+00:00';
  const T2 = '2026-12-02T10:00:00.654321+00:00';
  const urls = [
    'https://klinik.test/',
    'https://klinik.test/priser/',
    'https://klinik.test/kontakt/',
  ];
  const doc = baseDoc();
  doc.pages = doc.pages.slice(0, 3).map((row, i) => ({ ...row, url: urls[i], finalUrl: urls[i] }));
  const rowsAt = (versions, stamps) =>
    versions.map((version, i) => ({
      textSha256: sha(html(urls[i], version)),
      renderedAt: stamps[i],
    }));
  const setOf = (evidence) => {
    const next = clone(doc);
    next.pages.forEach((row, i) => Object.assign(row, evidence[i]));
    return canon(next);
  };
  const dir = makeRepo();
  let harnessDir;
  try {
    put(dir, 'README', 'x\n');
    const old = urls.map((url, i) => copy(dir, url, 0, T0));
    put(dir, PATH, setOf(rowsAt([0, 0, 0], [T0, T0, T0])));
    commit(dir, 'base');
    must(dir, 'checkout', '-q', '-b', 'a', 'master');
    const first = copy(dir, urls[0], 1, T1);
    put(dir, PATH, setOf(rowsAt([1, 0, 0], [T1, T0, T0])));
    commit(dir, 'a');
    must(dir, 'checkout', '-q', '-b', 'b', 'master');
    const second = copy(dir, urls[1], 1, T2);
    put(dir, PATH, setOf(rowsAt([0, 1, 0], [T0, T2, T0])));
    commit(dir, 'b');
    must(dir, 'checkout', '-q', 'a');
    must(dir, 'merge', '--no-edit', 'b');
    assert.equal(readFileSync(join(dir, PATH), 'utf8'), setOf(rowsAt([1, 1, 0], [T1, T2, T0])));

    const python = (args) =>
      spawnSync('python3', args, {
        encoding: 'utf8',
        env: { ...env, PYTHONDONTWRITEBYTECODE: '1' },
        timeout: TIMEOUT,
      });
    const audit = () =>
      python([
        join(repoRoot, 'backend/scripts/page-finder/audit-page-set-copies.py'),
        '--country',
        'SE',
        '--staged',
        '--root',
        dir,
      ]);
    harnessDir = mkdtempSync(join(tmpdir(), 'copy-refresh-harness-'));
    const harness = join(harnessDir, 'harness.py');
    writeFileSync(harness, HARNESS);
    const load = () => {
      const run = python([harness, repoRoot, dir]);
      assert.equal(run.status, 0, run.stderr);
      return JSON.parse(run.stdout.trim().split('\n').at(-1));
    };
    // Every resolved row must come from its expected text, found by hash, at its own url.
    const expectHash = (rows, expected) => {
      assert.deepEqual(
        rows.map((r) => r.url),
        urls,
      );
      assert.deepEqual(
        rows.map((r) => r.sha),
        expected,
      );
      assert.deepEqual(
        rows.map((r) => r.by),
        ['hash', 'hash', 'hash'],
      );
    };

    const ok = audit();
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.match(ok.stdout, /Kept pages with no stored copy: 0/);
    const expected = [first.sha, second.sha, old[2].sha];
    expectHash(load(), expected);

    // A URL-only fallback must fail: the copy for the new hash is gone but an old copy of the url stays.
    must(dir, 'rm', '-q', '-r', '--', first.folder);
    must(dir, 'rm', '-q', '-r', '--', second.folder);
    assert.equal(audit().status, 0, 'the audit counts urls only, so it cannot see this');
    assert.throws(() => expectHash(load(), expected));
    assert.deepEqual(
      load().map((r) => r.by),
      ['url', 'url', 'hash'],
    );

    // A missing copy for a page fails the audit.
    for (const folder of readdirSync(join(dir, `${STORE}/${ITEM}/playwright`))) {
      const meta = JSON.parse(
        readFileSync(join(dir, `${STORE}/${ITEM}/playwright`, folder, '_meta.json'), 'utf8'),
      );
      if (meta.source_url === urls[1])
        must(dir, 'rm', '-q', '-r', '--', join(`${STORE}/${ITEM}/playwright`, folder));
    }
    const missing = audit();
    assert.equal(missing.status, 1, missing.stdout);
    assert.match(missing.stdout, /Kept pages with no stored copy: 1/);
    assert.deepEqual(
      load().map((r) => r.by),
      ['url', 'missing', 'hash'],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (harnessDir) rmSync(harnessDir, { recursive: true, force: true });
  }
});

test('the registrar writes the same copy-refresh driver command the drain checks for (plan 8138)', () => {
  const src = readFileSync(join(dirname(driver), 'ensure-merge-drivers.mjs'), 'utf8');
  const row = /const COPY_REFRESH_ROW = \[\s*'[^']+',\s*'([^']+)',?\s*\];/.exec(src);
  assert.ok(row, 'ensure-merge-drivers.mjs has a COPY_REFRESH_ROW literal');
  assert.equal(row[1], COPY_REFRESH_DRIVER_COMMAND);
});
