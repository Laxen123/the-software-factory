// Name-paired coverage for the new local-imports module.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractLocalImportTargets } from './local-imports.mjs';

test('extractLocalImportTargets: static/named/bare/dynamic/export-from relative specifiers all picked up; bare package specifiers ignored', () => {
  const src = [
    "import foo from './foo.mjs';",
    "import './bar.mjs';",
    "const y = await import('./qux.mjs');",
    "export { z } from './zap.mjs';",
    "import fs from 'node:fs';",
    "import lodash from 'lodash';",
  ].join('\n');
  // no fromRel ⇒ a top-level importer: './x.mjs' resolves to a bare 'x.mjs'
  assert.deepEqual(extractLocalImportTargets(src).sort(), [
    'bar.mjs',
    'foo.mjs',
    'qux.mjs',
    'zap.mjs',
  ]);
});

test('extractLocalImportTargets: resolves specifiers against a NESTED importer, keeping the dir-relative path (plan 2062)', () => {
  const src = "import { ALL } from '../build-index-lib.mjs';\nimport './peer.mjs';";
  // a file at test-helpers/isolated-plan-repo.mjs: ../ climbs back to the coord-dir root,
  // ./peer.mjs stays inside test-helpers/ — both keyed by their true dir-relative path
  assert.deepEqual(extractLocalImportTargets(src, 'test-helpers/isolated-plan-repo.mjs').sort(), [
    'build-index-lib.mjs',
    'test-helpers/peer.mjs',
  ]);
});

test('extractLocalImportTargets: a specifier climbing ABOVE the coord dir keeps its ../, which normalizes to a real repo path at the comparison site (plan 2062)', () => {
  const src = "import { x } from '../nested/baz.mjs';";
  // from a TOP-LEVEL importer this escapes scripts/ — the raw target keeps the ..
  assert.deepEqual(extractLocalImportTargets(src), ['../nested/baz.mjs']);
});

test('extractLocalImportTargets: no imports → empty array', () => {
  assert.deepEqual(extractLocalImportTargets('console.log("hi");\n'), []);
});

test('extractLocalImportTargets: duplicate specifiers collapse to one entry', () => {
  const src = "import './dep.mjs';\nawait import('./dep.mjs');\n";
  assert.deepEqual(extractLocalImportTargets(src), ['dep.mjs']);
});

test('extractLocalImportTargets: import-shaped text in a COMMENT is not a dependency', () => {
  assert.deepEqual(extractLocalImportTargets("// import x from './ghost.mjs'\n"), []);
  assert.deepEqual(extractLocalImportTargets("/* await import('./ghost.mjs') */\n"), []);
  assert.deepEqual(
    extractLocalImportTargets("import a from './real.mjs'; // import './ghost.mjs'\n"),
    ['real.mjs'],
    'a real import on the same line as a quoted one still counts',
  );
});

test('extractLocalImportTargets: OVER-reports prose in a string, and that is the safe direction', () => {
  // Deliberate, and load-bearing (plan 2697 round 6). A revision filtered these out by testing
  // whether the import KEYWORD survived a strings-blanked pass; because the shared tokenizer
  // treats a template literal as ONE string, that also dropped a REAL `${import('./dep.mjs')}`.
  // Losing a real dependency makes two closures hash equal when they are not, which is strictly
  // worse than an extra phantom. So: over-report, never under-report, and callers absorb it.
  const prose = String.raw`const h = "use import './ghost.mjs'";` + '\n';
  assert.deepEqual(extractLocalImportTargets(prose), ['ghost.mjs'], 'phantom is tolerated');
  // The direction that must NEVER regress: a real import inside a template interpolation.
  const interpolated = String.raw`const x = ` + '`${' + String.raw`import('./dep.mjs')` + '}`;\n';
  assert.deepEqual(extractLocalImportTargets(interpolated), ['dep.mjs'], 'real import survives');
});
