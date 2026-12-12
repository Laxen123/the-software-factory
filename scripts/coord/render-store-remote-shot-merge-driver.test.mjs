// Name-pair tests for a genuinely new standalone merge-driver module (plan 5604).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const driver = fileURLToPath(
  new URL('./render-store-remote-shot-merge-driver.mjs', import.meta.url),
);
const env = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
);
const dates = ['2026-10-29T12:00:00Z', '2026-10-30T12:00:00Z', '2026-11-01T12:00:00Z'];

function resolve(base, ours, theirs, args = []) {
  const root = mkdtempSync(join(tmpdir(), 'meta-driver-'));
  try {
    const paths = ['O', 'A', 'B'].map((name) => join(root, name));
    [base, ours, theirs].forEach((text, i) => writeFileSync(paths[i], text));
    const child = spawnSync(process.execPath, [driver, ...paths, ...args], {
      env: env,
      encoding: 'utf8',
    });
    assert.equal(child.error, undefined);
    return { status: child.status, text: readFileSync(paths[1], 'utf8') };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const json = (value) => JSON.stringify(value);
const merged = (result) => {
  assert.equal(result.status, 0);
  return JSON.parse(result.text);
};
const conflict = (result) => {
  assert.equal(result.status, 1);
  assert.match(result.text, /<<<<<<< ours/);
  assert.match(result.text, />>>>>>> theirs/);
};
const shot = (uploadedAt, remoteKey) => ({
  uploadedAt,
  remoteKey,
  bytes: 1234,
  sha256: remoteKey,
  width: 1280,
  height: 7400,
});
const texts = dates.map((date, i) => JSON.stringify(shot(date, `shot-${i}`), null, 4) + '\n');
test('later upload wins whole stub byte-for-byte in both orientations', () => {
  for (const [a, b] of [
    [texts[1], texts[2]],
    [texts[2], texts[1]],
  ])
    assert.deepEqual(resolve(texts[0], a, b), { status: 0, text: texts[2] });
});
test('one-sided changes and equal sides use three-way before timestamps', () => {
  for (const [a, b] of [
    [texts[0], texts[1]],
    [texts[1], texts[0]],
  ])
    assert.deepEqual(resolve(texts[0], a, b), { status: 0, text: texts[1] });
  assert.deepEqual(resolve(texts[0], texts[1], texts[1]), { status: 0, text: texts[1] });
});
test('add/add selects later upload; naive and compact-offset timestamps rank by instant', () => {
  assert.deepEqual(resolve('', texts[1], texts[2]), { status: 0, text: texts[2] });
  const later = json(shot('2026-11-01T13:00:00+0200', 'later'));
  assert.deepEqual(resolve('', json(shot('2026-11-01T10:00:00', 'earlier')), later), {
    status: 0,
    text: later,
  });
});
test('equal or unparseable uploadedAt and invalid objects conflict', () => {
  for (const stamp of [dates[1], 'bad', null])
    conflict(resolve('', json(shot(dates[1], 'a')), json(shot(stamp, 'b'))));
  for (const invalid of ['{bad', 'null', '[]']) conflict(resolve('', texts[1], invalid));
});

test('abbreviated uploadedAt timestamps conflict instead of winning', () => {
  for (const stamp of ['2027', '2027Z']) {
    const malformed = json(shot(stamp, 'malformed'));
    for (const [a, b] of [
      [texts[1], malformed],
      [malformed, texts[1]],
    ])
      conflict(resolve('', a, b));
  }
});

test('impossible calendar uploadedAt conflicts in both orientations', () => {
  const valid = json(shot('2027-03-01T00:00:00Z', 'valid'));
  const invalid = json(shot('2027-02-30T00:00:00Z', 'invalid'));
  for (const [a, b] of [
    [valid, invalid],
    [invalid, valid],
  ])
    conflict(resolve('', a, b));
});

test('calendar and clock bounds are strict in the written offset', () => {
  const valid = json(shot('2027-03-01T00:00:00Z', 'valid'));
  for (const stamp of [
    '2027-02-30T00:00:00+0200',
    '2027-02-30T00:00:00-02:00',
    '2027-02-29T12:00',
    '2027-03-01T24:00:00Z',
    '2027-03-01T12:60:00Z',
    '2027-03-01T12:00:60Z',
    '2027-03-01T12:00:00+2400',
    '2027-03-01T12:00:00+0060',
  ])
    conflict(resolve('', valid, json(shot(stamp, 'invalid'))));
});
test('valid leap days, offset day crossings, minute precision and fractions remain accepted', () => {
  const early = json(shot('2024-01-01T00:00:00Z', 'early'));
  for (const stamp of [
    '2024-02-29T00:15:30.123456+0200',
    '2024-02-29T23:15:30-02:00',
    '2024-02-29 00:15',
    '2024-02-29T12:00:00+2359',
  ]) {
    const late = json(shot(stamp, 'late'));
    assert.deepEqual(resolve('', early, late), { status: 0, text: late });
  }
});
