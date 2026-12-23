// scripts/coord/shared-code-files.test.mjs (plan 8466)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyOverlapPath,
  overlapClassifyConfig,
  overlapIgnorePrefixes,
} from './shared-code-files.mjs';

const CFG = {
  seedShardDir: 'data/seed',
  shardIdPattern: 'items/[A-Z]{2}/(item-\\d+)\\.json',
  derivedShardDirs: ['src/derived/'],
  derivedGlobalFiles: ['src/derived-one.json'],
  jobOutputPrefixes: ['jobs/out/'],
  land: {
    coordinationOnlyPathPrefixes: ['docs/handoff/'],
    overlapIgnorePaths: ['docs/', '**/index.ts', 'shared/built.json'],
    overlapDataRoots: ['data/other/'],
    copyRefresh: {
      driver: 'page-copy',
      pathPattern: '^pages/(?<country>[A-Z]{2})/(?<id>item-[0-9]+)\\.json$',
      identity: { country: 'country', id: 'itemId' },
      rows: 'pages',
      rowKey: 'url',
      evidence: ['sha'],
    },
  },
};
const rules = overlapClassifyConfig(CFG);
const kind = (p) => classifyOverlapPath(p, rules);

test('overlapIgnorePrefixes: coordination prefixes plus land.overlapIgnorePaths; an absent key adds nothing', () => {
  assert.deepEqual(overlapIgnorePrefixes(CFG.land), [
    'docs/handoff/',
    'docs/',
    '**/index.ts',
    'shared/built.json',
  ]);
  assert.deepEqual(overlapIgnorePrefixes({ coordinationOnlyPathPrefixes: ['a/'] }), ['a/']);
  assert.deepEqual(overlapIgnorePrefixes(undefined), []);
});

test('classifyOverlapPath: docs, ignored files and coordination paths are left out', () => {
  for (const p of ['docs/a.md', 'docs/handoff/x.md', 'lib/index.ts', 'shared/built.json', 'docs/'])
    assert.equal(kind(p), 'left-out', p);
});

test('classifyOverlapPath: a record and its sidecar are records; other seed files are data', () => {
  assert.equal(kind('data/seed/items/SE/item-1.json'), 'record');
  assert.equal(kind('data/seed/items/SE/item-1.sidecar'), 'record');
  assert.equal(kind('data\\seed\\items\\SE\\item-1.json'), 'record');
  assert.equal(kind('data/seed/order.json'), 'data');
});

test('classifyOverlapPath: every configured data root and copy path is data, the rest is code', () => {
  for (const p of [
    'src/derived/a.json',
    'src/derived-one.json',
    'jobs/out/a.json',
    'data/other/a.json',
    'data/other/',
    'pages/SE/item-1.json',
  ])
    assert.equal(kind(p), 'data', p);
  for (const p of ['src/a.ts', 'src/derived-two.json', 'jobs/outer/a.mjs', 'pages/SE/notes.json'])
    assert.equal(kind(p), 'code', p);
});

test('classifyOverlapPath: an empty config or a bad pattern leaves every path code or data, never a throw', () => {
  assert.equal(
    classifyOverlapPath('data/seed/items/SE/item-1.json', overlapClassifyConfig({})),
    'code',
  );
  assert.equal(classifyOverlapPath('a.mjs', overlapClassifyConfig(null)), 'code');
  const bad = overlapClassifyConfig({ seedShardDir: 'data/seed', shardIdPattern: '(' });
  assert.equal(classifyOverlapPath('data/seed/items/SE/item-1.json', bad), 'data');
});
