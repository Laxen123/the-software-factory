// scripts/store-tear-watch.test.mjs — unit tests for the pnpm store-tear canary (plan 2365 T1/T2).
// Most fixtures are injected (fake `_scan`/`_readdir`/`_exec`) — nothing here spawns PowerShell or
// sleeps. The exception is deliberate: the structural-detection cases build a REAL synthetic
// `node_modules/.pnpm/` tree on disk (never the machine's real store), because the whole point of
// review finding [0] is that entry-name STRING decoding cannot substitute for walking the actual
// directory layout. Temp dirs come from the shared tracked-tmpdir helper so they cannot leak.
// See store-tear-watch.mjs's file header for the design this exercises.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  resolvePaths,
  resolveScanEntries,
  scanCorrupt,
  diffCorrupt,
  binState,
  diffBinState,
  sampleProcesses,
  capRing,
  runTick,
  JOURNAL_MAX_BYTES,
  buildAttributionRecord,
  slimEvent,
  CMDLINE_MAX_CHARS,
} from './store-tear-watch.mjs';
import { HEAL_JOURNAL_MAX_BYTES } from './install-main.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();
const tmp = (prefix) => mkdtempSync(join(tmpdir(), prefix));

// --- fixtures ------------------------------------------------------------------

// A synthetic store with exactly the two shapes that matter for finding [0]:
//   * a HASH-TRUNCATED scoped entry (`@csstools+css-parser-algori_<hash>`) whose real own package
//     dir is `@csstools/css-parser-algorithms` — the entry name does NOT contain it, so no string
//     decode can ever produce the right path; only walking the tree does.
//   * a plain flat entry, healthy, as a control.
// `writePkgJson: false` reproduces the exact corruption signature (own dir present, package.json
// gone) that install-main.mjs's healer keys on.
const TRUNCATED_ENTRY = '@csstools+css-parser-algori_a1b2c3d4e5';
const TRUNCATED_PKGDIR = '@csstools/css-parser-algorithms';

function buildStore({ truncatedTorn }) {
  const root = tmp('store-tear-');
  const pnpmDir = join(root, 'node_modules', '.pnpm');

  const truncNm = join(pnpmDir, TRUNCATED_ENTRY, 'node_modules');
  const truncPkg = join(truncNm, '@csstools', 'css-parser-algorithms');
  mkdirSync(truncPkg, { recursive: true });
  if (!truncatedTorn) {
    writeFileSync(join(truncPkg, 'package.json'), '{"name":"@csstools/css-parser-algorithms"}');
  }

  const flatPkg = join(pnpmDir, 'picocolors@1.1.1', 'node_modules', 'picocolors');
  mkdirSync(flatPkg, { recursive: true });
  writeFileSync(join(flatPkg, 'package.json'), '{"name":"picocolors"}');

  mkdirSync(join(root, 'node_modules', '.bin'), { recursive: true });
  writeFileSync(join(root, 'node_modules', '.bin', 'prettier.cmd'), '');

  return { root, pnpmDir, truncPkgJson: join(truncPkg, 'package.json') };
}

// --- resolvePaths (invariants hoisted out of the tick, finding [8]) -------------

test('resolvePaths: derives the .pnpm and .bin dirs once from the root', () => {
  // Drive-QUALIFIED anchor (plan 2552): a bare '/root' is drive-LESS, so these expectations would
  // hold only while resolvePaths keeps building with join() — a migration to resolve() reds them on
  // Windows alone. Anchoring both sides makes the two primitives agree on every platform.
  const rootDir = resolve('/root');
  const p = resolvePaths(rootDir);
  assert.equal(p.root, rootDir);
  assert.equal(p.pnpmDir, join(rootDir, 'node_modules', '.pnpm'));
  assert.equal(p.binDir, join(rootDir, 'node_modules', '.bin'));
});

// --- JOURNAL_MAX_BYTES is the imported constant, not a copy (finding [7]) -------

test('JOURNAL_MAX_BYTES IS install-main.mjs HEAL_JOURNAL_MAX_BYTES, not a re-declared literal', () => {
  assert.equal(JOURNAL_MAX_BYTES, HEAL_JOURNAL_MAX_BYTES);
});

// --- scanCorrupt: STRUCTURAL detection (finding [0]) ---------------------------

// The regression this pins: the previous implementation decoded the entry name to a package dir
// (strip @version, `+` → `/`), which for a hash-truncated entry yields
// `@csstools/css-parser-algori_a1b2c3d4e5` — a path that exists nowhere. It therefore read "missing"
// on tick one and the don't-report-a-pre-existing-condition rule suppressed it forever.
test('scanCorrupt: finds a torn HASH-TRUNCATED scoped entry whose own dir cannot be decoded from its name', () => {
  const { pnpmDir } = buildStore({ truncatedTorn: true });
  const corrupt = scanCorrupt(pnpmDir);
  assert.deepEqual(
    corrupt.map((c) => c.entry),
    [TRUNCATED_ENTRY],
  );
  // The pkgDir came from walking the tree — the entry name does not contain this string.
  assert.equal(corrupt[0].pkgDir, TRUNCATED_PKGDIR);
  assert.ok(!TRUNCATED_ENTRY.includes('css-parser-algorithms'));
  assert.equal(
    corrupt[0].path,
    join(pnpmDir, TRUNCATED_ENTRY, 'node_modules', TRUNCATED_PKGDIR, 'package.json'),
  );
});

test('scanCorrupt: a fully healthy store reports nothing corrupt', () => {
  const { pnpmDir } = buildStore({ truncatedTorn: false });
  assert.deepEqual(scanCorrupt(pnpmDir), []);
});

test('scanCorrupt: a nonexistent store dir is not corruption — returns [], never throws', () => {
  assert.deepEqual(scanCorrupt(join(tmp('store-tear-none-'), 'nope', '.pnpm')), []);
});

test('scanCorrupt: an injected _scan that throws collapses to [] (never fatal)', () => {
  const logs = [];
  const out = scanCorrupt('/whatever', {
    _scan: () => {
      throw new Error('boom');
    },
    log: (m) => logs.push(m),
  });
  assert.deepEqual(out, []);
  assert.match(logs.join('\n'), /store scan failed/);
});

test('scanCorrupt: an `entries` narrowing list is forwarded to scanPnpmStore as _entries', () => {
  let seen;
  scanCorrupt('/whatever', {
    entries: ['a@1', 'b@2'],
    _scan: (dir, opts) => {
      seen = opts._entries;
      return [];
    },
  });
  assert.deepEqual(seen, ['a@1', 'b@2']);
});

// --- resolveScanEntries (--targets is a NARROWING filter, finding [1]) ----------

test('resolveScanEntries: no --targets means null — scan the WHOLE store', () => {
  assert.equal(resolveScanEntries('/pnpm', []), null);
  assert.equal(resolveScanEntries('/pnpm', null), null);
});

test('resolveScanEntries: matching names narrow the scan to exactly those entries', () => {
  const _readdir = () => [
    { name: 'picocolors@1.1.1', isDirectory: () => true },
    { name: '@babel+parser@7.29.3', isDirectory: () => true },
    { name: 'lock.yaml', isDirectory: () => false },
  ];
  assert.deepEqual(resolveScanEntries('/pnpm', ['picocolors@1.1.1'], { _readdir }), [
    'picocolors@1.1.1',
  ]);
});

test('resolveScanEntries: a rotted/absent name WARNS loudly instead of silently never firing', () => {
  const logs = [];
  const _readdir = () => [{ name: 'picocolors@1.2.0', isDirectory: () => true }];
  const out = resolveScanEntries('/pnpm', ['picocolors@1.2.0', 'picocolors@1.1.1'], {
    _readdir,
    log: (m) => logs.push(m),
  });
  assert.deepEqual(out, ['picocolors@1.2.0']);
  assert.match(logs.join('\n'), /not present in the store/);
  assert.match(logs.join('\n'), /picocolors@1\.1\.1/);
});

test('resolveScanEntries: --targets matching NOTHING falls back to a full scan and warns — never watches nothing', () => {
  const logs = [];
  const _readdir = () => [{ name: 'picocolors@1.2.0', isDirectory: () => true }];
  const out = resolveScanEntries('/pnpm', ['picocolors@1.1.1'], {
    _readdir,
    log: (m) => logs.push(m),
  });
  assert.equal(out, null); // full-store scan
  assert.match(logs.join('\n'), /matched NOTHING/);
});

test('resolveScanEntries: an unlistable store dir warns and falls back to a full scan', () => {
  const logs = [];
  const _readdir = () => {
    throw new Error('EPERM');
  };
  const out = resolveScanEntries('/pnpm', ['x@1'], { _readdir, log: (m) => logs.push(m) });
  assert.equal(out, null);
  assert.match(logs.join('\n'), /could not list/);
});

// --- diffCorrupt (edge-triggered) ----------------------------------------------

const c = (entry, pkgDir = 'p') => ({ entry, pkgDir, path: `/x/${entry}/package.json` });

test('diffCorrupt: no previous state (startup) emits nothing and merely seeds the baseline', () => {
  const r = diffCorrupt(null, [c('picocolors@1.1.1')]);
  assert.deepEqual(r.events, []);
  assert.deepEqual(Object.keys(r.state), ['picocolors@1.1.1']);
});

test('diffCorrupt: an entry entering the corrupt set fires pkg_json_missing exactly ONCE, then recovered when it leaves', () => {
  let state = diffCorrupt(null, []).state; // armed, clean baseline

  let r = diffCorrupt(state, [c('picocolors@1.1.1')]);
  assert.deepEqual(
    r.events.map((e) => e.event),
    ['pkg_json_missing'],
  );
  state = r.state;

  // Still corrupt on the next two ticks — edge-triggered, so no re-report.
  r = diffCorrupt(state, [c('picocolors@1.1.1')]);
  assert.deepEqual(r.events, []);
  state = r.state;
  r = diffCorrupt(state, [c('picocolors@1.1.1')]);
  assert.deepEqual(r.events, []);
  state = r.state;

  r = diffCorrupt(state, []);
  assert.deepEqual(
    r.events.map((e) => e.event),
    ['recovered'],
  );
  assert.deepEqual(diffCorrupt(r.state, []).events, []);
});

test('diffCorrupt: records the scoped-vs-flat axis (T1) on every event via the real entry name', () => {
  const state = diffCorrupt(null, []).state;
  const r = diffCorrupt(state, [c(TRUNCATED_ENTRY, TRUNCATED_PKGDIR), c('picocolors@1.1.1')]);
  assert.deepEqual(
    r.events.map((e) => ({ entry: e.entry, scoped: e.scoped })),
    [
      { entry: TRUNCATED_ENTRY, scoped: true },
      { entry: 'picocolors@1.1.1', scoped: false },
    ],
  );
});

test('diffCorrupt: each entry arms independently — a second victim fires while the first stays torn', () => {
  let state = diffCorrupt(diffCorrupt(null, []).state, [c('a@1')]).state;
  const r = diffCorrupt(state, [c('a@1'), c('b@2')]);
  assert.deepEqual(
    r.events.map((e) => ({ event: e.event, entry: e.entry })),
    [{ event: 'pkg_json_missing', entry: 'b@2' }],
  );
});

// --- binState / diffBinState ----------------------------------------------------

test('binState: existing .bin reports exists:true and the entry count', () => {
  const _readdir = () => ['a.cmd', 'b.cmd', 'c'];
  assert.deepEqual(binState('/root/node_modules/.bin', { _readdir }), { exists: true, count: 3 });
});

test('binState: a readdir failure (ENOENT or otherwise) reports exists:false, count:0', () => {
  const _readdir = () => {
    const e = new Error('nope');
    e.code = 'ENOENT';
    throw e;
  };
  assert.deepEqual(binState('/root/node_modules/.bin', { _readdir }), { exists: false, count: 0 });
});

test('diffBinState: a count DROP emits bin_count_drop', () => {
  const events = diffBinState({ exists: true, count: 10 }, { exists: true, count: 7 });
  assert.deepEqual(events, [{ event: 'bin_count_drop', binCount: 7, prevBinCount: 10 }]);
});

test('diffBinState: equal or INCREASING count emits nothing', () => {
  assert.deepEqual(diffBinState({ exists: true, count: 10 }, { exists: true, count: 10 }), []);
  assert.deepEqual(diffBinState({ exists: true, count: 10 }, { exists: true, count: 12 }), []);
});

test('diffBinState: .bin disappearing emits bin_missing', () => {
  const events = diffBinState({ exists: true, count: 10 }, { exists: false, count: 0 });
  assert.deepEqual(events, [{ event: 'bin_missing', binCount: 0, prevBinCount: 10 }]);
});

test('diffBinState: .bin coming back emits recovered', () => {
  const events = diffBinState({ exists: false, count: 0 }, { exists: true, count: 10 });
  assert.deepEqual(events, [{ event: 'recovered', binCount: 10, prevBinCount: 0 }]);
});

test('diffBinState: no previous state (first tick) emits nothing — nothing to diff against yet', () => {
  assert.deepEqual(diffBinState(null, { exists: true, count: 10 }), []);
});

// --- sampleProcesses (never throws) ---------------------------------------------

test('sampleProcesses: returns [] and never throws when the injected _exec throws', () => {
  const _exec = () => {
    throw new Error('pwsh not found');
  };
  assert.deepEqual(sampleProcesses({ _exec }), []);
});

test('sampleProcesses: returns [] on unparsable JSON from _exec, never throws', () => {
  const _exec = () => 'not json';
  assert.deepEqual(sampleProcesses({ _exec }), []);
});

test('sampleProcesses: a single CIM match (ConvertTo-Json returns an object, not an array) is normalized to a one-element array', () => {
  const _exec = () => JSON.stringify({ ProcessId: 123, Name: 'node.exe', CommandLine: 'node x' });
  const result = sampleProcesses({ _exec });
  assert.equal(Array.isArray(result), true);
  assert.equal(result.length, 1);
  assert.equal(result[0].ProcessId, 123);
});

test('sampleProcesses: multiple matches parse straight through as an array', () => {
  const _exec = () =>
    JSON.stringify([
      { ProcessId: 1, Name: 'pnpm' },
      { ProcessId: 2, Name: 'node' },
    ]);
  assert.equal(sampleProcesses({ _exec }).length, 2);
});

test('sampleProcesses: empty stdout returns []', () => {
  const _exec = () => '';
  assert.deepEqual(sampleProcesses({ _exec }), []);
});

// --- capRing (finding [2]: slice(-0) returned the WHOLE array) -------------------

test('capRing: keeps the last N entries', () => {
  assert.deepEqual(capRing([1, 2, 3, 4, 5], 3), [3, 4, 5]);
  assert.deepEqual(capRing([1, 2], 3), [1, 2]);
});

test('capRing: size 0 keeps NOTHING — the slice(-0) === slice(0) whole-array bug', () => {
  assert.deepEqual(capRing([1, 2, 3], 0), []);
});

test('capRing: a negative or non-numeric size also keeps nothing, never the whole array', () => {
  assert.deepEqual(capRing([1, 2, 3], -5), []);
  assert.deepEqual(capRing([1, 2, 3], NaN), []);
});

// --- runTick (composition + swallow-everything) ---------------------------------

function fakeDeps(overrides = {}) {
  return {
    paths: resolvePaths('/root'),
    now: 1000,
    dueForProcSample: false,
    _scan: () => [],
    _readdir: () => ['a.cmd'],
    _exec: () => '[]',
    ...overrides,
  };
}

test('runTick: a clean tick (nothing corrupt, .bin stable) produces no events', () => {
  const { state, events } = runTick({}, fakeDeps());
  assert.deepEqual(events, []);
  assert.equal(state.bin.exists, true);
});

test('runTick: an entry turning corrupt produces an event carrying procNow AND procHistory', () => {
  const state = runTick({}, fakeDeps()).state; // prime an armed baseline tick
  const { events } = runTick(
    state,
    fakeDeps({
      _scan: () => [{ entry: 'picocolors@1.1.1', entryPath: '/root/e', pkgDir: 'picocolors' }],
    }),
  );
  assert.equal(events.length, 1);
  assert.equal(events[0].event, 'pkg_json_missing');
  assert.deepEqual(events[0].procNow, []);
  assert.deepEqual(events[0].procHistory, []); // no proc sample has been due yet
});

test('runTick: dueForProcSample appends to the ring buffer and caps it at procHistorySize', () => {
  let state = {};
  for (let i = 0; i < 12; i++) {
    state = runTick(state, fakeDeps({ now: i, dueForProcSample: true })).state;
  }
  assert.equal(state.procHistory.length, 10); // default procHistorySize
});

test('runTick: procHistorySize 0 keeps an EMPTY ring buffer across many sampling ticks', () => {
  let state = {};
  for (let i = 0; i < 12; i++) {
    state = runTick(state, fakeDeps({ now: i, dueForProcSample: true, procHistorySize: 0 })).state;
  }
  assert.deepEqual(state.procHistory, []);
});

// Finding [4]: the header justifies the slow process cadence by shell-out cost, so a tick that both
// samples on schedule AND detects an event must shell out ONCE, not twice, for that same instant.
test('runTick: a scheduled sample coinciding with an event shells out exactly ONCE, reusing the sample', () => {
  const state = runTick({}, fakeDeps()).state;
  let execCalls = 0;
  const corrupt = () => [{ entry: 'a@1', entryPath: '/root/e', pkgDir: 'a' }];
  const r = runTick(
    state,
    fakeDeps({
      _scan: corrupt,
      dueForProcSample: true,
      _exec: () => {
        execCalls++;
        return JSON.stringify([{ ProcessId: 7, Name: 'pnpm' }]);
      },
    }),
  );
  assert.equal(execCalls, 1);
  assert.equal(r.events.length, 1);
  // The reused sample is the one recorded in BOTH places for that instant.
  assert.deepEqual(r.events[0].procNow, [{ ProcessId: 7, Name: 'pnpm' }]);
  assert.deepEqual(r.state.procHistory.at(-1).procs, [{ ProcessId: 7, Name: 'pnpm' }]);
});

test('runTick: an event with NO scheduled sample this tick still takes one sample', () => {
  const state = runTick({}, fakeDeps()).state;
  let execCalls = 0;
  runTick(
    state,
    fakeDeps({
      _scan: () => [{ entry: 'a@1', entryPath: '/root/e', pkgDir: 'a' }],
      _exec: () => {
        execCalls++;
        return '[]';
      },
    }),
  );
  assert.equal(execCalls, 1);
});

test('runTick: an internal throw (e.g. a broken _readdir on the bin check) does not propagate', () => {
  const badDeps = fakeDeps({
    _readdir: () => {
      throw new Error('boom, but not ENOENT');
    },
  });
  assert.doesNotThrow(() => runTick({}, badDeps));
});

test('runTick: a broken _scan is swallowed by scanCorrupt — no events, never throws', () => {
  const badDeps = fakeDeps({
    _scan: () => {
      throw new Error('boom');
    },
  });
  assert.doesNotThrow(() => {
    const { events } = runTick({}, badDeps);
    assert.deepEqual(events, []);
  });
});

// --- end-to-end against a REAL synthetic store (the finding-[0] regression) ------

// The old string-decoding watcher could never fire for a hash-truncated entry: its computed path
// matched nothing, so the target read missing at startup and was suppressed for the life of the run.
// This walks the full path — arm on a healthy store, tear the file, tick — on exactly that shape.
test('runTick end-to-end: a hash-truncated entry torn AFTER startup fires pkg_json_missing, then recovered', () => {
  const { root, truncPkgJson } = buildStore({ truncatedTorn: false });
  const paths = resolvePaths(root);
  const deps = { paths, _exec: () => '[]' };

  let state = runTick({}, { ...deps, now: 1 }).state;
  assert.deepEqual(Object.keys(state.corrupt), []); // healthy baseline, armed

  rmSync(truncPkgJson);
  let r = runTick(state, { ...deps, now: 2 });
  assert.deepEqual(
    r.events.map((e) => ({ event: e.event, entry: e.entry, pkgDir: e.pkgDir, scoped: e.scoped })),
    [
      {
        event: 'pkg_json_missing',
        entry: TRUNCATED_ENTRY,
        pkgDir: TRUNCATED_PKGDIR,
        scoped: true,
      },
    ],
  );
  state = r.state;

  // Still torn — no re-report.
  r = runTick(state, { ...deps, now: 3 });
  assert.deepEqual(r.events, []);
  state = r.state;

  // Healed (as install-main.mjs would) — one recovered event.
  writeFileSync(truncPkgJson, '{"name":"@csstools/css-parser-algorithms"}');
  r = runTick(state, { ...deps, now: 4 });
  assert.deepEqual(
    r.events.map((e) => e.event),
    ['recovered'],
  );
});

// ── plan 2401: the journal-writer fix (slim events + deduped attribution sidecar) ──────────────
// The original writer put full procNow + 10-sample procHistory INLINE on every event (~950KB a
// line, over the 512KB rotation cap), so each append rotated the journal and evicted every prior
// line — the journal could never hold the >=2 events the plan's own trip condition required.

test('plan 2401: buildAttributionRecord dedupes processes across procNow and history samples', () => {
  const pA = {
    ProcessId: 1,
    ParentProcessId: 9,
    CreationDate: 'T1',
    Name: 'node.exe',
    CommandLine: 'node a.mjs',
  };
  const pB = {
    ProcessId: 2,
    ParentProcessId: 9,
    CreationDate: 'T2',
    Name: 'pnpm.exe',
    CommandLine: 'pnpm install',
  };
  const rec = buildAttributionRecord(
    'batch-1',
    [pA, pB],
    [
      { ts: 100, procs: [pA] },
      { ts: 200, procs: [pA, pB] },
    ],
  );
  assert.equal(rec.event, 'proc_attribution');
  assert.equal(rec.batchId, 'batch-1');
  // pA appears in procNow + both samples but is stored ONCE.
  assert.equal(Object.keys(rec.procs).length, 2);
  assert.deepEqual(rec.nowProcs, ['1|T1', '2|T2']);
  assert.deepEqual(
    rec.samples.map((s) => s.ts),
    [100, 200],
  );
  assert.deepEqual(rec.samples[1].procs, ['1|T1', '2|T2']);
  assert.equal(rec.procs['2|T2'].cmd, 'pnpm install');
});

test('plan 2401: buildAttributionRecord truncates pathological command lines', () => {
  const long = {
    ProcessId: 3,
    CreationDate: 'T3',
    Name: 'node.exe',
    CommandLine: 'node --test ' + 'x'.repeat(9000),
  };
  const rec = buildAttributionRecord('b', [long], []);
  assert.equal(rec.procs['3|T3'].cmd.length, CMDLINE_MAX_CHARS);
  // A pid recycled with a DIFFERENT creation date stays a distinct process.
  const rec2 = buildAttributionRecord(
    'b',
    [
      { ProcessId: 4, CreationDate: 'T4', CommandLine: 'a' },
      { ProcessId: 4, CreationDate: 'T5', CommandLine: 'b' },
    ],
    [],
  );
  assert.equal(Object.keys(rec2.procs).length, 2);
});

test('plan 2401: slimEvent drops the fat proc fields, keeps the rest, links the batch', () => {
  const ev = {
    event: 'pkg_json_missing',
    entry: 'picocolors@1.1.1',
    scoped: false,
    binCount: 0,
    procNow: [{ ProcessId: 1 }],
    procHistory: [
      { ts: 1, procs: [] },
      { ts: 2, procs: [] },
    ],
  };
  const slim = slimEvent(ev, 'batch-9');
  assert.equal(slim.procNow, undefined);
  assert.equal(slim.procHistory, undefined);
  assert.equal(slim.batchId, 'batch-9');
  assert.equal(slim.procNowCount, 1);
  assert.equal(slim.procHistorySamples, 2);
  assert.equal(slim.entry, 'picocolors@1.1.1');
  // The slim line is what actually fits under the rotation cap — by orders of magnitude.
  assert.ok(JSON.stringify(slim).length < 1024);
});

test('plan 2401: a full attribution record for a realistic sample set fits under the rotation cap', () => {
  // ~200 unique processes with truncation-length command lines — the 2026-07-29 capture's shape.
  const procs = Array.from({ length: 200 }, (_, i) => ({
    ProcessId: i,
    ParentProcessId: 1,
    CreationDate: `2026-07-29T14:0${i % 10}:00`,
    Name: 'node.exe',
    CommandLine: 'node '.padEnd(600, 'y'),
  }));
  const history = Array.from({ length: 10 }, (_, i) => ({ ts: i, procs }));
  const rec = buildAttributionRecord('big', procs, history);
  assert.ok(
    JSON.stringify(rec).length < JOURNAL_MAX_BYTES / 2,
    'one batch record must leave room for several batches under the cap',
  );
});
