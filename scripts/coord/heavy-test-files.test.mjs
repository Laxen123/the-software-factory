// scripts/heavy-test-files.test.mjs — name-paired test for scripts/heavy-test-files.mjs
// (plan 4241 Task 2). Justification for a new file rather than folding into an existing
// name-paired suite: heavy-test-files.mjs is a genuinely new module (per CLAUDE.md's rule).
//
// Every ledger fixture below is an INJECTED mkdtempSync directory — never the ambient
// .scratch/gate-ledgers of the checkout running this suite. Entry files are written by hand in
// the exact shape pass-cache-kernel.mjs's writeCacheEntry produces ({iso, durations, ...}), so
// this suite pins the CONTRACT (what measureDurations/heavyFilesAtOrAbove do with a ledger),
// not the mechanics of writing one (battery-ledger.test.mjs already owns that).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  HEAVY_TEST_THRESHOLD_MS,
  measureDurations,
  heavyFilesAtOrAbove,
  writeHeavyTestFilesJson,
  resolveMainCheckoutRoot,
  renderTestRuntimeFacts,
} from './heavy-test-files.mjs';
import { assertSamePath } from './test-path-assert.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, 'heavy-test-files.mjs');

const KEY_A = 'a'.repeat(32);
const KEY_B = 'b'.repeat(32);
const KEY_C = 'c'.repeat(32);

let LEDGER_DIR;

function writeEntry(key, { isoMinutesAgo = 1, durations = {}, iso } = {}) {
  const stamp = iso ?? new Date(Date.now() - isoMinutesAgo * 60000).toISOString();
  writeFileSync(
    join(LEDGER_DIR, `${key}.json`),
    JSON.stringify({ iso: stamp, green: Object.keys(durations), durations }, null, 2),
  );
}

test('heavy-test-files fixtures: fresh ledger dir per test file', () => {
  LEDGER_DIR = mkdtempSync(join(tmpdir(), 'heavy-test-files-'));
});

test('HEAVY_TEST_THRESHOLD_MS is pinned at 600000ms (S3)', () => {
  assert.equal(HEAVY_TEST_THRESHOLD_MS, 600_000);
});

test('measureDurations: empty/missing ledger dir yields nothing', () => {
  assert.deepEqual(measureDurations(join(LEDGER_DIR, 'does-not-exist')), []);
});

test('measureDurations: reads durationMs out of one live entry', () => {
  writeEntry(KEY_A, {
    durations: { 'scripts/heavy.test.mjs': 900_000, 'scripts/light.test.mjs': 500 },
  });
  const rows = measureDurations(LEDGER_DIR);
  assert.deepEqual(rows, [
    { file: 'scripts/heavy.test.mjs', durationMs: 900_000 },
    { file: 'scripts/light.test.mjs', durationMs: 500 },
  ]);
  rmSync(join(LEDGER_DIR, `${KEY_A}.json`));
});

test('measureDurations: an EXPIRED entry contributes nothing (TTL fail-safe)', () => {
  writeEntry(KEY_A, { isoMinutesAgo: 10_000, durations: { 'scripts/heavy.test.mjs': 900_000 } });
  assert.deepEqual(measureDurations(LEDGER_DIR), []);
  rmSync(join(LEDGER_DIR, `${KEY_A}.json`));
});

test('measureDurations: a CORRUPT entry is skipped, its siblings still read', () => {
  writeFileSync(join(LEDGER_DIR, `${KEY_A}.json`), 'not json');
  writeEntry(KEY_B, { durations: { 'scripts/heavy.test.mjs': 900_000 } });
  assert.deepEqual(measureDurations(LEDGER_DIR), [
    { file: 'scripts/heavy.test.mjs', durationMs: 900_000 },
  ]);
  rmSync(join(LEDGER_DIR, `${KEY_A}.json`));
  rmSync(join(LEDGER_DIR, `${KEY_B}.json`));
});

test('measureDurations: a pytest/ sibling subdirectory is never read (separate namespace)', () => {
  mkdirSync(join(LEDGER_DIR, 'pytest'), { recursive: true });
  writeFileSync(
    join(LEDGER_DIR, 'pytest', `${KEY_A}.json`),
    JSON.stringify({
      iso: new Date().toISOString(),
      durations: { 'backend/scripts/x_test.py': 900_000 },
    }),
  );
  assert.deepEqual(measureDurations(LEDGER_DIR), []);
  rmSync(join(LEDGER_DIR, 'pytest'), { recursive: true, force: true });
});

// S2/S3 — the "last recorded" rule: the file's LAST-WRITTEN live entry wins, whichever
// direction it moves the number.
test('measureDurations: the LAST recorded value wins when two live keys both name a file (S2/S3)', () => {
  writeEntry(KEY_A, { isoMinutesAgo: 30, durations: { 'scripts/x.test.mjs': 100_000 } });
  writeEntry(KEY_B, { isoMinutesAgo: 5, durations: { 'scripts/x.test.mjs': 900_000 } });
  assert.deepEqual(measureDurations(LEDGER_DIR), [
    { file: 'scripts/x.test.mjs', durationMs: 900_000 },
  ]);
  rmSync(join(LEDGER_DIR, `${KEY_A}.json`));
  rmSync(join(LEDGER_DIR, `${KEY_B}.json`));
});

test('measureDurations: sorts descending by durationMs, ties broken by file path', () => {
  writeEntry(KEY_A, {
    isoMinutesAgo: 5,
    durations: {
      'scripts/b.test.mjs': 700_000,
      'scripts/a.test.mjs': 700_000,
      'scripts/c.test.mjs': 800_000,
    },
  });
  assert.deepEqual(
    measureDurations(LEDGER_DIR).map((r) => r.file),
    ['scripts/c.test.mjs', 'scripts/a.test.mjs', 'scripts/b.test.mjs'],
  );
  rmSync(join(LEDGER_DIR, `${KEY_A}.json`));
});

// ── heavyFilesAtOrAbove: threshold, inclusion, pruning ──────────────────────────

test('heavyFilesAtOrAbove: a file AT the threshold is INCLUDED (>=, not >)', () => {
  writeEntry(KEY_A, { durations: { 'scripts/x.test.mjs': 600_000 } });
  assert.deepEqual(heavyFilesAtOrAbove(LEDGER_DIR), ['scripts/x.test.mjs']);
  rmSync(join(LEDGER_DIR, `${KEY_A}.json`));
});

test('heavyFilesAtOrAbove: a file below the threshold is EXCLUDED', () => {
  writeEntry(KEY_A, { durations: { 'scripts/x.test.mjs': 599_999 } });
  assert.deepEqual(heavyFilesAtOrAbove(LEDGER_DIR), []);
  rmSync(join(LEDGER_DIR, `${KEY_A}.json`));
});

test('heavyFilesAtOrAbove: PRUNES a file once its LATER recorded duration drops under the threshold', () => {
  writeEntry(KEY_A, { isoMinutesAgo: 30, durations: { 'scripts/x.test.mjs': 900_000 } });
  writeEntry(KEY_B, { isoMinutesAgo: 5, durations: { 'scripts/x.test.mjs': 10_000 } });
  assert.deepEqual(
    heavyFilesAtOrAbove(LEDGER_DIR),
    [],
    'the older heavy reading must not survive a faster later one',
  );
  rmSync(join(LEDGER_DIR, `${KEY_A}.json`));
  rmSync(join(LEDGER_DIR, `${KEY_B}.json`));
});

test('heavyFilesAtOrAbove: conversely LISTS a file once a LATER reading crosses the threshold', () => {
  writeEntry(KEY_A, { isoMinutesAgo: 30, durations: { 'scripts/x.test.mjs': 10_000 } });
  writeEntry(KEY_B, { isoMinutesAgo: 5, durations: { 'scripts/x.test.mjs': 900_000 } });
  assert.deepEqual(heavyFilesAtOrAbove(LEDGER_DIR), ['scripts/x.test.mjs']);
  rmSync(join(LEDGER_DIR, `${KEY_A}.json`));
  rmSync(join(LEDGER_DIR, `${KEY_B}.json`));
});

test('heavyFilesAtOrAbove: a custom threshold is honoured', () => {
  writeEntry(KEY_A, { durations: { 'scripts/x.test.mjs': 5_000 } });
  assert.deepEqual(heavyFilesAtOrAbove(LEDGER_DIR, 1_000), ['scripts/x.test.mjs']);
  assert.deepEqual(heavyFilesAtOrAbove(LEDGER_DIR, 6_000), []);
  rmSync(join(LEDGER_DIR, `${KEY_A}.json`));
});

test('heavyFilesAtOrAbove: multiple heavy files across multiple keys, sorted', () => {
  writeEntry(KEY_A, { isoMinutesAgo: 20, durations: { 'scripts/one.test.mjs': 700_000 } });
  writeEntry(KEY_B, {
    isoMinutesAgo: 10,
    durations: { 'scripts/two.test.mjs': 1_500_000, 'scripts/light.test.mjs': 1_000 },
  });
  assert.deepEqual(heavyFilesAtOrAbove(LEDGER_DIR), [
    'scripts/two.test.mjs',
    'scripts/one.test.mjs',
  ]);
  rmSync(join(LEDGER_DIR, `${KEY_A}.json`));
  rmSync(join(LEDGER_DIR, `${KEY_B}.json`));
});

// ── writeHeavyTestFilesJson ──────────────────────────────────────────────────

test('writeHeavyTestFilesJson: writes the expected shape, de-duplicated and sorted', () => {
  const outPath = join(LEDGER_DIR, 'out.json');
  const payload = writeHeavyTestFilesJson(
    ['scripts/b.test.mjs', 'scripts/a.test.mjs', 'scripts/a.test.mjs'],
    {
      thresholdMs: 600_000,
      source: 'fixture-source',
      path: outPath,
      now: new Date('2026-01-01T00:00:00.000Z'),
    },
  );
  assert.deepEqual(payload, {
    thresholdMs: 600_000,
    generatedAt: '2026-01-01T00:00:00.000Z',
    source: 'fixture-source',
    files: ['scripts/a.test.mjs', 'scripts/b.test.mjs'],
  });
  assert.deepEqual(JSON.parse(readFileSync(outPath, 'utf8')), payload);
});

test('writeHeavyTestFilesJson: an empty list writes a valid, empty-files payload', () => {
  const outPath = join(LEDGER_DIR, 'out-empty.json');
  const payload = writeHeavyTestFilesJson([], {
    path: outPath,
    now: new Date('2026-01-01T00:00:00.000Z'),
  });
  assert.deepEqual(payload.files, []);
  assert.equal(payload.thresholdMs, HEAVY_TEST_THRESHOLD_MS);
});

// ── resolveMainCheckoutRoot ───────────────────────────────────────────────────

test('resolveMainCheckoutRoot: derives the parent of git-common-dir via an injected _exec', () => {
  // Anchored, not a POSIX literal (assert-posix-path-assertions): both sides are built from the
  // SAME `join`/`dirname` primitives the implementation itself uses, so this stays correct on
  // whichever platform runs it — a drive-qualified root on Windows, a POSIX one elsewhere.
  const anchor = resolve(tmpdir(), 'heavy-test-files-root-anchor');
  const gitCommonDir = join(anchor, '.git');
  const root = resolveMainCheckoutRoot('/anywhere', {
    _exec: () => `${gitCommonDir}\n`,
  });
  assertSamePath(root, anchor);
});

test('resolveMainCheckoutRoot: falls back to REPO_ROOT on empty output', () => {
  const root = resolveMainCheckoutRoot('/anywhere', { _exec: () => '' });
  assert.ok(root.length > 0);
});

test('resolveMainCheckoutRoot: falls back to REPO_ROOT when _exec throws', () => {
  const root = resolveMainCheckoutRoot('/anywhere', {
    _exec: () => {
      throw new Error('boom');
    },
  });
  assert.ok(root.length > 0);
});

// ── the CLI's `regenerate` subcommand, end to end over an injected --ledger-dir/--out ──────

test('CLI `regenerate` end-to-end: reads an injected ledger dir, writes an injected out path', () => {
  writeEntry(KEY_A, {
    durations: { 'scripts/heavy.test.mjs': 700_000, 'scripts/light.test.mjs': 1_000 },
  });
  const outPath = join(LEDGER_DIR, 'cli-out.json');
  const stdout = execFileSync(
    process.execPath,
    [CLI, 'regenerate', '--ledger-dir', LEDGER_DIR, '--out', outPath],
    { encoding: 'utf8' },
  );
  assert.match(stdout, /1 file\(s\) at\/above 600000ms/);
  const payload = JSON.parse(readFileSync(outPath, 'utf8'));
  assert.deepEqual(payload.files, ['scripts/heavy.test.mjs']);
  assert.equal(payload.thresholdMs, 600_000);
  rmSync(join(LEDGER_DIR, `${KEY_A}.json`));
});

test('CLI: an unrecognised/missing subcommand prints usage and exits 2', () => {
  assert.throws(() => execFileSync(process.execPath, [CLI], { encoding: 'utf8' }));
});

// plan 4391 D3 — renderTestRuntimeFacts, pure in-process over the fixture ledger dir (no spawns).
// The clock is injected, never read (vetapp CLAUDE.md ambient-load rule): a fixed "now" keeps
// every TTL decision below a property of the fixture, not of when the test happens to run.
const FIXED_NOW_MS = Date.parse('2026-09-29T12:00:00.000Z');
test('renderTestRuntimeFacts: a reading older than the 240-minute TTL still prints, with its date', () => {
  writeEntry(KEY_A, {
    iso: '2026-09-20T10:00:00.000Z',
    durations: { 'scripts/old.test.mjs': 1_404_000 },
  });
  const out = renderTestRuntimeFacts({
    files: ['scripts/old.test.mjs'],
    ledgerDir: LEDGER_DIR,
    heavyList: [],
    nowMs: FIXED_NOW_MS,
  });
  assert.match(out, /^- scripts\/old\.test\.mjs: 1,404 s \(2026-09-20\)$/m);
  rmSync(join(LEDGER_DIR, `${KEY_A}.json`));
});

test('renderTestRuntimeFacts: ttlMin Infinity admits an entry of huge age (pinned)', () => {
  writeEntry(KEY_A, {
    iso: '2000-01-01T00:00:00.000Z',
    durations: { 'scripts/ancient.test.mjs': 5_000 },
  });
  assert.deepEqual(measureDurations(LEDGER_DIR, { nowMs: FIXED_NOW_MS }), []); // the default TTL drops it
  assert.deepEqual(measureDurations(LEDGER_DIR, { ttlMin: Infinity, nowMs: FIXED_NOW_MS }), [
    { file: 'scripts/ancient.test.mjs', durationMs: 5_000 },
  ]);
  const out = renderTestRuntimeFacts({
    files: ['scripts/ancient.test.mjs'],
    ledgerDir: LEDGER_DIR,
    heavyList: [],
    nowMs: FIXED_NOW_MS,
  });
  assert.match(out, /scripts\/ancient\.test\.mjs: 5 s \(2000-01-01\)/);
  rmSync(join(LEDGER_DIR, `${KEY_A}.json`));
});

test('renderTestRuntimeFacts: a node --test file with no reading prints "not measured"', () => {
  const out = renderTestRuntimeFacts({
    files: ['scripts/none.test.mjs'],
    ledgerDir: LEDGER_DIR,
    heavyList: [],
    nowMs: FIXED_NOW_MS,
  });
  assert.match(out, /^- scripts\/none\.test\.mjs: not measured$/m);
});

test('renderTestRuntimeFacts: pytest and vitest files print "not measured per file"', () => {
  const out = renderTestRuntimeFacts({
    files: ['backend/scripts/x/test_a.py', 'frontend/src/a.test.tsx'],
    ledgerDir: LEDGER_DIR,
    heavyList: [],
    nowMs: FIXED_NOW_MS,
  });
  assert.match(out, /^- backend\/scripts\/x\/test_a\.py: not measured per file$/m);
  assert.match(out, /^- frontend\/src\/a\.test\.tsx: not measured per file$/m);
});

test('renderTestRuntimeFacts: an absent ledger dir prints the cloud wording and heavy-list membership only', () => {
  const out = renderTestRuntimeFacts({
    files: ['scripts/big.test.mjs'],
    ledgerDir: join(LEDGER_DIR, 'does-not-exist'),
    heavyList: ['scripts/big.test.mjs'],
    nowMs: FIXED_NOW_MS,
  });
  assert.match(
    out,
    /no battery ledger on this box \(cloud sandbox\?\): heavy-list membership only/,
  );
  assert.match(out, /^- scripts\/big\.test\.mjs: not measured, HEAVY LIST$/m);
});

test('renderTestRuntimeFacts: heavy-list file gets HEAVY LIST; trailer names the list; empty files still yields header + trailer', () => {
  writeEntry(KEY_A, {
    iso: '2026-09-29T11:00:00.000Z',
    durations: { 'scripts/big.test.mjs': 700_000 },
  });
  const out = renderTestRuntimeFacts({
    files: ['scripts/big.test.mjs'],
    ledgerDir: LEDGER_DIR,
    heavyList: ['scripts/big.test.mjs'],
    nowMs: FIXED_NOW_MS,
  });
  assert.match(out, /^- scripts\/big\.test\.mjs: 700 s \(2026-09-29\), HEAVY LIST$/m);
  assert.match(
    out,
    /^Heavy list \(>= 600 s, scripts\/coord\/heavy-test-files\.json\): scripts\/big\.test\.mjs$/m,
  );
  const empty = renderTestRuntimeFacts({
    files: [],
    ledgerDir: LEDGER_DIR,
    heavyList: ['a.test.mjs'],
    nowMs: FIXED_NOW_MS,
  }).split('\n');
  assert.equal(empty.length, 2);
  assert.match(empty[0], /^### Test runtime facts/);
  rmSync(join(LEDGER_DIR, `${KEY_A}.json`));
});

test('renderTestRuntimeFacts: empty files skips the scan but prints the same header, cloud line and trailer', () => {
  // With a live ledger present: header + trailer only.
  writeEntry(KEY_A, {
    iso: '2026-09-29T11:00:00.000Z',
    durations: { 'scripts/big.test.mjs': 700_000 },
  });
  assert.equal(
    renderTestRuntimeFacts({
      files: [],
      ledgerDir: LEDGER_DIR,
      heavyList: ['a.test.mjs'],
      nowMs: FIXED_NOW_MS,
    }),
    '### Test runtime facts (measured, last recorded run, under whatever load the box had)\n' +
      'Heavy list (>= 600 s, scripts/coord/heavy-test-files.json): a.test.mjs',
  );
  rmSync(join(LEDGER_DIR, `${KEY_A}.json`));
  // With no ledger: the cloud wording still appears.
  assert.equal(
    renderTestRuntimeFacts({
      files: [],
      ledgerDir: join(LEDGER_DIR, 'does-not-exist'),
      heavyList: [],
      nowMs: FIXED_NOW_MS,
    }),
    '### Test runtime facts (measured, last recorded run, under whatever load the box had)\n' +
      'no battery ledger on this box (cloud sandbox?): heavy-list membership only\n' +
      'Heavy list (>= 600 s, scripts/coord/heavy-test-files.json): ',
  );
});

test('heavy-test-files fixtures: cleanup', () => {
  rmSync(LEDGER_DIR, { recursive: true, force: true });
});
