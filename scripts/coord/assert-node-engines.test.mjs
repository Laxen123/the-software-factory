// New-module name-pair: tests the dependency-free engines comparator added in plan 4879.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkNodeEngines, readNodeEngines } from './assert-node-engines.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();

test('engines compares major, minor and patch numerically, including the boundary', () => {
  for (const [nodeVersion, ok] of [
    ['22.22.0', false],
    ['24.9.99', false],
    ['24.10.0', true],
    ['24.10.1', true],
    ['24.22.0', true],
    ['25.0.0', true],
  ]) {
    const result = checkNodeEngines({ nodeVersion, enginesRange: '>=24.10.0' });
    assert.equal(result.ok, ok);
    assert.ok(result.message.includes(nodeVersion));
    assert.ok(result.message.includes('>=24.10.0'));
    // The fix hint rides only on a miss.
    assert.equal(/scripts\/cloud-env-setup\.sh/.test(result.message), !ok);
  }
});

test('unsupported ranges and malformed versions fail clearly', () => {
  for (const enginesRange of ['^24.10.0', '>=24', '>=24.10.0 <25']) {
    const result = checkNodeEngines({ nodeVersion: '24.22.0', enginesRange });
    assert.equal(result.ok, false);
    assert.match(result.message, /unsupported version\/range/);
  }
  assert.equal(
    checkNodeEngines({ nodeVersion: '24.22.0-pre', enginesRange: '>=24.10.0' }).ok,
    false,
  );
});

test('a checkout that declares no engines.node is skipped, never failed', () => {
  for (const enginesRange of [null, undefined, '']) {
    const result = checkNodeEngines({ nodeVersion: '22.22.0', enginesRange });
    assert.equal(result.ok, true);
    assert.match(result.message, /^NODE-ENGINES: SKIP/);
  }
});

test('readNodeEngines reads the named root, and returns null for a missing file or field', () => {
  const root = mkdtempSync(join(tmpdir(), 'node-engines-'));
  try {
    assert.equal(readNodeEngines(root), null);
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'x' }));
    assert.equal(readNodeEngines(root), null);
    writeFileSync(join(root, 'package.json'), JSON.stringify({ engines: { node: '>=24.10.0' } }));
    assert.equal(readNodeEngines(root), '>=24.10.0');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
