// Name-paired tests for the shared Git store counter and self-tidy thresholds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { countStoreObjects, selfTidyDue } from './git-store-count.mjs';

const absent = () => Object.assign(new Error('absent'), { code: 'ENOENT' });

test('the store count excludes kept packs, includes cruft, and samples the loose fan-out', () => {
  const lockTime = new Date('2026-11-29T10:08:00Z');
  const dirs = {
    pack: [
      'ordinary.pack',
      'ordinary.idx',
      'cruft.pack',
      'cruft.mtimes',
      'kept.pack',
      'kept.keep',
      'orphan.keep',
    ],
    '00': ['x', 'y'],
    e0: ['z'],
    17: ['a'.repeat(38), '2'.repeat(38), 'f'.repeat(37), 'G'.repeat(38), 'tmp_obj'],
  };
  const readDir = (path) => {
    for (const [name, entries] of Object.entries(dirs)) {
      if (path === join('g', 'objects', name)) return entries;
    }
    throw absent();
  };
  const statFile = (path) => {
    assert.equal(path, join('g', 'objects', 'maintenance.lock'));
    return { mtime: lockTime };
  };
  assert.deepEqual(countStoreObjects('g', { readDir, statFile }), {
    packs: 2,
    kept: 1,
    loose: 3 * 32,
    loose17: 2,
    maintenanceLockTime: lockTime,
  });
});

for (const [format, length] of [
  ['SHA-1', 38],
  ['SHA-256', 62],
]) {
  test(`the objects/17/ sample counts ${format} loose object names`, () => {
    const readDir = (path) => {
      if (path === join('g', 'objects', '17')) {
        return ['a'.repeat(length), 'A'.repeat(length), 'a'.repeat(length - 1), 'tmp_obj'];
      }
      throw absent();
    };
    const statFile = () => {
      throw absent();
    };
    assert.equal(countStoreObjects('g', { readDir, statFile }).loose17, 1);
  });
}

test('missing sample folders and lock are normal for a fresh store', () => {
  const missing = () => {
    throw absent();
  };
  assert.deepEqual(countStoreObjects('g', { readDir: missing, statFile: missing }), {
    packs: 0,
    kept: 0,
    loose: 0,
    loose17: 0,
    maintenanceLockTime: null,
  });
});

for (const [failedPart, unavailable] of [
  ['pack', { packs: null, kept: null }],
  ['00', { loose: null }],
  ['17', { loose17: null }],
  ['maintenance.lock', { maintenanceLockTime: null }],
]) {
  test(`an unreadable ${failedPart} leaves the other store readings available`, () => {
    const lockTime = new Date('2026-11-29T10:08:00Z');
    const denied = Object.assign(new Error('unreadable'), { code: 'EACCES' });
    const readDir = (path) => {
      if (path === join('g', 'objects', failedPart)) throw denied;
      if (path === join('g', 'objects', 'pack')) return ['live.pack', 'saved.pack', 'saved.keep'];
      if (path === join('g', 'objects', '00')) return ['loose'];
      if (path === join('g', 'objects', '17')) return ['a'.repeat(38)];
      throw absent();
    };
    const statFile = () => {
      if (failedPart === 'maintenance.lock') throw denied;
      return { mtime: lockTime };
    };
    assert.deepEqual(countStoreObjects('g', { readDir, statFile }), {
      packs: 1,
      kept: 1,
      loose: 32,
      loose17: 1,
      maintenanceLockTime: lockTime,
      ...unavailable,
    });
  });
}

test('only strictly exceeding an enabled Git threshold makes a self-tidy due', () => {
  const limits = { packLimit: 50, autoLimit: 6700 };
  assert.deepEqual(selfTidyDue({ ...limits, packs: 50, loose17: 27 }), {
    packsDue: false,
    looseDue: false,
    loose17Limit: 27,
  });
  assert.equal(selfTidyDue({ ...limits, packs: 51, loose17: 27 }).packsDue, true);
  assert.equal(selfTidyDue({ ...limits, packs: 50, loose17: 28 }).looseDue, true);
  for (const off of [0, -1]) {
    assert.equal(selfTidyDue({ ...limits, packLimit: off, packs: 51 }).packsDue, false);
    assert.equal(selfTidyDue({ ...limits, packLimit: off, loose17: 28 }).looseDue, true);
    const disabled = selfTidyDue({ ...limits, autoLimit: off, packs: 51, loose17: 28 });
    assert.equal(disabled.packsDue, false);
    assert.equal(disabled.looseDue, false);
  }
});
