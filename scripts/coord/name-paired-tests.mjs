#!/usr/bin/env node
// scripts/coord/name-paired-tests.mjs — the ONE push-time test selection rule (plan 5282).
//
// A changed file runs only its name-paired test. There is no import closure, no module-to-test
// edge map, no fixed smoke set and no cap: anything this rule does not pair is not run at push
// (the daily full-suite pass owns everything else). The suites and their roots are DATA, read
// from coord.config.json `pushTests.suites[]`; this module carries no project path of its own.
//
// The rules, per suite family:
//   every family   a changed test file of the suite (`testPattern`) runs itself.
//   node-test      `<dir>/X.mjs` (also .js/.cjs) -> `<dir>/X.test.mjs`; `<dir>/X.sh` ->
//                  `<dir>/X.test.mjs`, else the first existing test along X's hyphen-separated
//                  stem prefixes in the same dir (`a-b-c.sh` -> `a-b-c`, `a-b`, `a`), so a piece
//                  sourced by a parent script selects the parent's self-test. `.sh` only.
//   pytest         `x-y.py` / `_x_y.py` -> `test_x_y.py` or `x_y_test.py` (dash -> underscore,
//                  a leading `_` also stripped) beside it, plus the nearest `tests/` or
//                  `__tests__/` walking up from its directory to the suite root.
//   vitest-tests-dir  `<srcDir>/<sub>/X.ts` -> `<testsDir>/<sub>/X.test.ts` or
//                  `<testsDir>/X.test.ts` (also `.test.mjs`), plus `X.test.ts` beside it or in a
//                  sibling `__tests__/`.
//   vitest-beside  `X.ts(x)` -> `X.test.ts(x)` / `X.tz.test.ts(x)` beside it or in a sibling
//                  `__tests__/`.
//   mirrorRoots    (vitest families) a changed source under a shared root the suite's own runner
//                  never collects pairs, by its file stem, to the suite's test files of the same
//                  stem (`X.test.ts(x)` / `X.tz.test.ts(x)`); an `index` stem pairs nothing.
//   folderTests    (every family, plan 6217) a changed file under one of a row's `roots` (and
//                  matching `match`, when given) selects its test.
//   testMatch      a folderTests row can select tests by name pattern within its suite (plan 7149).
//   snapshots      (vitest families) `__snapshots__/X.snap` pairs with `X` beside that folder.
// A tested deploy (`folderTests: false`) leaves out the push-only folder rows and snapshot pair.
// All selected tests match the suite's `testPattern`. Name pairs also require an existing file.
//
//   node scripts/coord/name-paired-tests.mjs --files-from <path> [--json] [--config <path>]
//
// Exit 0 on success (an empty selection included), 2 on a usage or config error.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gitRepoIsolatedEnv } from './child-env.mjs';
import { repoRootFrom } from './scripts-anchor.mjs';

export const FAMILIES = Object.freeze(['node-test', 'pytest', 'vitest-tests-dir', 'vitest-beside']);

const SOURCE_RX = /\.(?:[cm]?[jt]sx?)$/;
const NODE_SOURCE_RX = /\.(?:mjs|cjs|js|sh)$/;

function posix(p) {
  return String(p).replace(/\\/g, '/').replace(/^\.\//, '').trim();
}

// A root names a folder (or one file): `backend/scripts` and `backend/scripts/` both mean that
// folder, never a sibling sharing its prefix such as `backend/scripts-old/`. `.`, `./` and `/`
// (bare: empty or `.`) mean the whole repo.
function bareRoot(r) {
  const bare = String(r).replace(/\/+$/, '');
  return bare === '.' ? '' : bare;
}

function under(file, roots) {
  return (roots ?? []).some((r) => {
    const bare = bareRoot(r);
    return bare === '' || file === bare || file.startsWith(`${bare}/`);
  });
}

function splitPath(rel) {
  const i = rel.lastIndexOf('/');
  return i === -1 ? ['', rel] : [rel.slice(0, i), rel.slice(i + 1)];
}

const at = (d, name) => (d ? `${d}/${name}` : name);

// ── config ────────────────────────────────────────────────────────────────────────────────────

function fail(msg) {
  throw new Error(`pushTests config: ${msg}`);
}

/** Validate and normalize one `pushTests.suites[]` row. */
export function normalizeSuite(raw, index = 0) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    fail(`suites[${index}] must be an object`);
  const { name, family } = raw;
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(name))
    fail(`suites[${index}].name is invalid`);
  if (!FAMILIES.includes(family))
    fail(`suite ${name}: family must be one of ${FAMILIES.join(', ')}`);
  const roots = raw.roots;
  if (
    !Array.isArray(roots) ||
    !roots.length ||
    roots.some((r) => typeof r !== 'string' || !r.trim())
  ) {
    fail(`suite ${name}: roots must be a non-empty list of paths`);
  }
  if (!Array.isArray(raw.run) || !raw.run.length || raw.run.some((a) => typeof a !== 'string')) {
    fail(`suite ${name}: run must be a non-empty argv list`);
  }
  if (!raw.run.includes('{files}')) fail(`suite ${name}: run must carry a {files} placeholder`);
  if (typeof raw.testPattern !== 'string' || !raw.testPattern)
    fail(`suite ${name}: testPattern is required`);
  let testRx;
  try {
    testRx = new RegExp(raw.testPattern);
  } catch (e) {
    fail(`suite ${name}: testPattern does not compile (${e.message})`);
  }
  if (
    family === 'vitest-tests-dir' &&
    (typeof raw.testsDir !== 'string' || typeof raw.srcDir !== 'string')
  ) {
    fail(`suite ${name}: a vitest-tests-dir suite needs srcDir and testsDir`);
  }
  const suiteRoots = roots.map(posix);
  const exclude = (raw.exclude ?? []).map(posix);
  if (exclude.some((e) => !bareRoot(e))) {
    fail(`suite ${name}: exclude entries must be paths below the repo root`);
  }
  const folderTests = normalizeFolderTests(raw.folderTests, {
    name,
    testRx,
    roots: suiteRoots,
    exclude,
  });
  return {
    name,
    gate: typeof raw.gate === 'string' && raw.gate ? raw.gate : name,
    family,
    roots: suiteRoots,
    folderTests,
    exclude,
    mirrorRoots: (raw.mirrorRoots ?? []).map(posix),
    testRx,
    testsDir: raw.testsDir ? posix(raw.testsDir).replace(/\/$/, '') : null,
    srcDir: raw.srcDir ? posix(raw.srcDir).replace(/\/$/, '') : null,
    run: [...raw.run],
    cwd: posix(raw.cwd ?? '.') || '.',
  };
}

/** Validate `folderTests` rows; absent reads as []. */
function normalizeFolderTests(rows, { name, testRx, roots, exclude }) {
  if (rows === undefined || rows === null) return [];
  if (!Array.isArray(rows)) fail(`suite ${name}: folderTests must be a list`);
  return rows.map((row, i) => {
    const where = `suite ${name}: folderTests[${i}]`;
    if (!row || typeof row !== 'object' || Array.isArray(row)) fail(`${where} must be an object`);
    const hasTest = Object.hasOwn(row, 'test');
    const hasTestMatch = Object.hasOwn(row, 'testMatch');
    if (hasTest === hasTestMatch) fail(`${where} must have exactly one of test or testMatch`);
    let test = null;
    let testMatch = null;
    if (hasTest) {
      if (typeof row.test !== 'string' || !row.test.trim()) fail(`${where}.test is required`);
      test = posix(row.test);
      if (!testRx.test(test)) fail(`${where}.test does not match the suite's testPattern`);
      if (!under(test, roots)) fail(`${where}.test is not under the suite's roots`);
      if (under(test, exclude)) fail(`${where}.test is under the suite's exclude`);
    } else {
      if (typeof row.testMatch !== 'string' || !row.testMatch)
        fail(`${where}.testMatch must be a regex string`);
      try {
        testMatch = new RegExp(row.testMatch);
      } catch (e) {
        fail(`${where}.testMatch does not compile (${e.message})`);
      }
    }
    if (
      !Array.isArray(row.roots) ||
      !row.roots.length ||
      row.roots.some((r) => typeof r !== 'string' || !r.trim())
    ) {
      fail(`${where}.roots must be a non-empty list of paths`);
    }
    let matchRx = null;
    if (row.match !== undefined && row.match !== null) {
      if (typeof row.match !== 'string' || !row.match)
        fail(`${where}.match must be a regex string`);
      try {
        matchRx = new RegExp(row.match);
      } catch (e) {
        fail(`${where}.match does not compile (${e.message})`);
      }
    }
    return { test, testMatch, roots: row.roots.map(posix), matchRx };
  });
}

/**
 * Read `pushTests` from coord.config.json (raw JSON: the shared normalizer does not carry this
 * key). Returns `{ wallSeconds, noWallEnv, suites }`; an absent block is "no suites, no wall".
 */
export function loadPushTestsConfig(repoRoot, configPath = join(repoRoot, 'coord.config.json')) {
  if (!existsSync(configPath)) return { wallSeconds: 0, noWallEnv: [], suites: [] };
  const raw = JSON.parse(readFileSync(configPath, 'utf8'))?.pushTests;
  if (raw === undefined || raw === null) return { wallSeconds: 0, noWallEnv: [], suites: [] };
  if (typeof raw !== 'object' || Array.isArray(raw)) fail('pushTests must be an object');
  const wallSeconds = raw.wallSeconds ?? 0;
  if (!Number.isInteger(wallSeconds) || wallSeconds < 0)
    fail('wallSeconds must be a whole number >= 0');
  const noWallEnv = raw.noWallEnv ?? [];
  if (!Array.isArray(noWallEnv) || noWallEnv.some((v) => typeof v !== 'string' || !v)) {
    fail('noWallEnv must be a list of environment variable names');
  }
  const suites = (raw.suites ?? []).map(normalizeSuite);
  const names = new Set();
  for (const s of suites) {
    if (names.has(s.name)) fail(`duplicate suite name ${s.name}`);
    names.add(s.name);
  }
  return { wallSeconds, noWallEnv, suites };
}

// ── the per-family pair rules (pure; `exists` is injected) ───────────────────────────────────

/** Copied from the retired vitest selector's namePairCandidates (plan 4392), parametrized. */
export function vitestPairCandidates(suite, rel) {
  const m = /^(.*?)([^/]+?)\.(?:[cm]?[jt]sx?)$/.exec(rel);
  if (!m) return [];
  const dir = m[1].replace(/\/$/, '');
  const stem = m[2];
  const suffixes = ['test.ts', 'test.tsx', 'test.mjs', 'test.js', 'tz.test.ts', 'tz.test.tsx'];
  const out = [];
  for (const s of suffixes)
    out.push(at(dir, `${stem}.${s}`), at(at(dir, '__tests__'), `${stem}.${s}`));
  if (suite.family === 'vitest-tests-dir' && rel.startsWith(`${suite.srcDir}/`)) {
    const sub = dir.slice(suite.srcDir.length).replace(/^\//, '');
    for (const s of ['test.ts', 'test.mjs']) {
      out.push(at(at(suite.testsDir, sub), `${stem}.${s}`), `${suite.testsDir}/${stem}.${s}`);
    }
  }
  return out;
}

function pytestStem(base) {
  return base.replace(/\.py$/, '').replace(/-/g, '_');
}

function isPytestTestName(base) {
  return base.startsWith('test_') || base.endsWith('_test.py');
}

/** `x-y.py` -> its test files: beside it, then the nearest tests/ or __tests__/ walking up. */
export function pytestPairCandidates(suite, rel, exists) {
  if (!rel.endsWith('.py')) return [];
  const [dir, base] = splitPath(rel);
  if (isPytestTestName(base)) return [];
  const stem = pytestStem(base);
  const wanted = new Set([`test_${stem}.py`, `${stem}_test.py`]);
  if (stem.replace(/^_+/, '')) wanted.add(`test_${stem.replace(/^_+/, '')}.py`);
  const hits = [];
  for (const w of wanted) if (exists(at(dir, w))) hits.push(at(dir, w));
  const top = suite.roots
    .map((r) => r.replace(/\/$/, ''))
    .find((r) => dir === r || dir.startsWith(`${r}/`));
  let level = dir;
  for (;;) {
    const near = [];
    for (const sub of ['tests', '__tests__']) {
      for (const w of wanted) if (exists(at(at(level, sub), w))) near.push(at(at(level, sub), w));
    }
    if (near.length) {
      hits.push(...near);
      break;
    }
    if (!level || level === top) break;
    level = splitPath(level)[0];
  }
  return hits;
}

// A `.sh` stem falls back along its hyphen prefixes (`a-b-c` -> `a-b-c`, `a-b`, `a`): a shell
// script has no unit-test seam of its own, so a piece sourced by a parent script
// (`a-b.sh` by `a.sh`) is tested through the parent's self-test. A shorter stem
// counts only when a PARENT script of that stem sits beside it (`a.sh` next to
// `a-b.sh`), so a spelling match with an unrelated component's test never selects it
// (review finding 5be7ff). A JS module never falls back: it carries its own name-paired test.
function shellStemFallbacks(stem) {
  const parts = stem.split('-');
  const out = [];
  for (let n = parts.length; n >= 1; n--) {
    const s = parts.slice(0, n).join('-');
    if (s) out.push(s);
  }
  return out;
}

/** `X.mjs` -> `X.test.mjs`; `X.sh` -> the FIRST existing of `X.test.mjs` and its hyphen-prefix fallbacks. */
function nodeTestPairCandidates(rel, exists) {
  if (!NODE_SOURCE_RX.test(rel)) return [];
  const [dir, base] = splitPath(rel);
  const stem = base.replace(NODE_SOURCE_RX, '');
  if (!rel.endsWith('.sh')) return [at(dir, `${stem}.test.mjs`)];
  const first = shellStemFallbacks(stem)
    .filter((s) => s === stem || exists(at(dir, `${s}.sh`)))
    .map((s) => at(dir, `${s}.test.mjs`))
    .find((t) => exists(t));
  return first ? [first] : [];
}

function mirrorStem(rel) {
  const m = /([^/]+?)\.(?:[cm]?[jt]sx?)$/.exec(rel);
  return m && m[1] !== 'index' ? m[1] : null;
}

function testStem(testRel) {
  const m = /([^/]+?)(?:\.tz)?\.(?:test|spec)\.[cm]?[jt]sx?$/.exec(testRel);
  return m ? m[1] : null;
}

function defaultListFiles(repoRoot) {
  return (roots) => {
    if (!roots.length) return [];
    const paths = roots.map((r) => bareRoot(r) || '.');
    const args = ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...paths];
    const out = execFileSync('git', args, {
      cwd: repoRoot,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      env: gitRepoIsolatedEnv(),
    });
    return out.split('\0').filter(Boolean).map(posix);
  };
}

function normalizeChanged(changedFiles) {
  return [...new Set((changedFiles ?? []).map(posix).filter(Boolean))];
}

function lazySuiteTests(suite, list) {
  let tests;
  return () => {
    tests ??= list(suite.roots).filter(
      (t) => under(t, suite.roots) && suite.testRx.test(t) && !under(t, suite.exclude),
    );
    return tests;
  };
}

function folderHits(suite, changed, suiteTests) {
  const hits = new Set();
  for (const [i, ft] of (suite.folderTests ?? []).entries()) {
    const hit = changed.some(
      (f) => under(f, ft.roots) && !under(f, suite.exclude) && (!ft.matchRx || ft.matchRx.test(f)),
    );
    if (!hit) continue;
    if (ft.testMatch) {
      if (!suiteTests) {
        throw new Error(
          `suite ${suite.name}: folderTests[${i}].testMatch requires repoRoot or listFiles`,
        );
      }
      for (const t of suiteTests()) if (ft.testMatch.test(t)) hits.add(t);
    } else {
      hits.add(ft.test);
    }
  }
  return [...hits].sort();
}

/**
 * The tests paired by folder or file: `{ [suiteName]: string[] }` of the suite's `folderTests`
 * whose roots (and match) a changed file hits. Name patterns use the suite's file listing.
 */
export function folderTestsFor(changedFiles, { suites, repoRoot, listFiles } = {}) {
  const changed = normalizeChanged(changedFiles);
  const list = listFiles ?? (repoRoot ? defaultListFiles(repoRoot) : null);
  const out = {};
  for (const raw of suites ?? []) {
    const suite = raw.testRx ? raw : normalizeSuite(raw);
    out[suite.name] = folderHits(suite, changed, list && lazySuiteTests(suite, list));
  }
  return out;
}

/**
 * The selection: `{ [suiteName]: string[] }` of repo-relative test paths, sorted, deduped.
 * `folderTests: false` (a tested deploy) leaves out the push-only folder rows and snapshot pair.
 * @param {string[]} changedFiles   repo-relative paths (deleted paths are fine)
 * @param {{suites: object[], repoRoot: string, exists?: (rel:string)=>boolean, listFiles?: (roots:string[])=>string[], folderTests?: boolean}} opts
 */
export function pairedTestsFor(
  changedFiles,
  { suites, repoRoot, exists, listFiles, folderTests = true } = {},
) {
  const isFile = exists ?? ((rel) => existsSync(join(repoRoot, rel)));
  const list = listFiles ?? defaultListFiles(repoRoot);
  const changed = normalizeChanged(changedFiles);
  const out = {};
  for (const raw of suites ?? []) {
    const suite = raw.testRx ? raw : normalizeSuite(raw);
    const picked = new Set();
    const suiteTests = lazySuiteTests(suite, list);
    const keep = (t) => {
      if (suite.testRx.test(t) && !under(t, suite.exclude) && isFile(t)) picked.add(t);
    };
    let mirrorIndex = null;
    for (const f of changed) {
      if (under(f, suite.roots) && !under(f, suite.exclude)) {
        if (suite.testRx.test(f)) {
          keep(f);
          continue;
        }
        if (suite.family === 'node-test') nodeTestPairCandidates(f, isFile).forEach(keep);
        else if (suite.family === 'pytest') pytestPairCandidates(suite, f, isFile).forEach(keep);
        else {
          const snapshot = folderTests && /^(.*\/)?__snapshots__\/([^/]+)\.snap$/.exec(f);
          if (snapshot) keep(`${snapshot[1] ?? ''}${snapshot[2]}`);
          else if (SOURCE_RX.test(f)) vitestPairCandidates(suite, f).forEach(keep);
        }
      } else if (
        suite.family.startsWith('vitest') &&
        under(f, suite.mirrorRoots) &&
        SOURCE_RX.test(f)
      ) {
        const stem = mirrorStem(f);
        if (!stem || /\.(?:test|spec)\./.test(f)) continue;
        if (!mirrorIndex) {
          mirrorIndex = new Map();
          for (const t of suiteTests()) {
            const s = testStem(t);
            if (s) mirrorIndex.set(s, [...(mirrorIndex.get(s) ?? []), t]);
          }
        }
        (mirrorIndex.get(stem) ?? []).forEach(keep);
      }
    }
    // Folder rows select paths directly so a renamed or deleted test still prints red.
    if (folderTests) folderHits(suite, changed, suiteTests).forEach((t) => picked.add(t));
    out[suite.name] = [...picked].sort();
  }
  return out;
}

// ── CLI ───────────────────────────────────────────────────────────────────────────────────────

export function readFileList(path) {
  return readFileSync(path, 'utf8').split(/\r?\n/).map(posix).filter(Boolean);
}

export function main(argv = process.argv.slice(2)) {
  const repoRoot = repoRootFrom(dirname(fileURLToPath(import.meta.url)));
  const flag = (name) => {
    const i = argv.indexOf(name);
    return i === -1 ? undefined : argv[i + 1];
  };
  const filesFrom = flag('--files-from');
  if (!filesFrom) {
    console.error('usage: name-paired-tests.mjs --files-from <path> [--json] [--config <path>]');
    return 2;
  }
  let config;
  try {
    config = loadPushTestsConfig(repoRoot, flag('--config') ?? join(repoRoot, 'coord.config.json'));
  } catch (e) {
    console.error(`name-paired-tests: ${e.message}`);
    return 2;
  }
  const selection = pairedTestsFor(readFileList(filesFrom), { suites: config.suites, repoRoot });
  if (argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify(selection, null, 2)}\n`);
  } else {
    for (const [suite, files] of Object.entries(selection)) {
      console.log(`${suite}: ${files.length} file(s)`);
      for (const f of files) console.log(`  ${f}`);
    }
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}
