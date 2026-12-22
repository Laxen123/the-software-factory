// scripts/coord/battery-ledger.test.mjs — tests for what is left of the battery ledger after plan
// 5282: the reporter specifier, the reporter's truncation-safe JSONL parsers, and the read-only
// ledger-dir readers heavy-test-files.mjs uses.
//
// The invariant every parser case defends: A FILE IS NEVER READ AS GREEN UNLESS A COMPLETE,
// UNAMBIGUOUS "this file passed" SIGNAL REACHED DISK — a truncated write, a corrupt line, an
// expired or malformed entry all degrade to "no evidence". The back half of this file (search
// EMPIRICAL) re-verifies, against the REAL node:test runner on whatever node this suite runs
// under, the facts battery-ledger-reporter.mjs's own header pins: that a node:test custom reporter
// carries a genuine per-file pass signal, and how to identify that file-level event under this
// repo's actual (relative-path) invocation shape.
import { test } from 'node:test';
import { scrubGitRepoSelectors } from './child-env.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import {
  resolveLedgerDir,
  resolveMainCheckoutRoot,
  listLedgerKeys,
  entryIso,
  readDurations,
  DEFAULT_TTL_MIN,
  parseTruncationSafeJsonLines,
  parseLedgerEvents,
  toPosixRelative,
  REPORTER_SPECIFIER,
  // The stand-in reporter a caller re-attaches; the EMPIRICAL test at the bottom of this file is
  // what pins it to node's own behaviour, so it is imported rather than re-spelled.
  defaultNonTtyReporter,
} from './battery-ledger.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';
import { fakeExec } from './fake-git-exec.mjs';

const mkdtempSync = trackedMkdtempSync();

scrubGitRepoSelectors();

// Imported, never rebuilt here: these cases must spawn the SAME reporter specifier production
// callers use, or a relocation could leave this file green against a path no caller uses. See
// REPORTER_SPECIFIER's own comment in battery-ledger.mjs for why it is a file:// URL.
const REPORTER = REPORTER_SPECIFIER;
const ISO = '2026-08-16T10:00:00.000Z';
const at = (min) => Date.parse(ISO) + min * 60000;

// --- pure: parseTruncationSafeJsonLines (plan 3223 review round: finding 10/CONFIRMED) ---------
//
// The shared scaffolding parseLedgerEvents and parsePytestLedgerEvents both build on — pinned
// directly so a future edit to ONE of those two callers cannot silently re-fork the truncation
// contract by inlining its own copy again.

test('parseTruncationSafeJsonLines: a well-formed multi-line stream yields one object per line, in order', () => {
  const text = [JSON.stringify({ a: 1 }), JSON.stringify({ a: 2 }), ''].join('\n');
  assert.deepEqual(parseTruncationSafeJsonLines(text), [{ a: 1 }, { a: 2 }]);
});

test('parseTruncationSafeJsonLines: the LAST segment is unconditionally dropped, even when it is itself valid JSON with no trailing newline', () => {
  // The load-bearing property this whole feature depends on: the function never inspects WHETHER
  // the trailing segment parses before dropping it — a lucky-looking partial write must never
  // sneak through as evidence, in EITHER caller.
  const text = JSON.stringify({ a: 1 }) + '\n' + JSON.stringify({ a: 2 }); // a: 2 has no trailing \n
  assert.deepEqual(parseTruncationSafeJsonLines(text), [{ a: 1 }]);
});

test('parseTruncationSafeJsonLines: a corrupt middle line is skipped without poisoning its siblings', () => {
  const text = [JSON.stringify({ a: 1 }), 'not valid json {{{', JSON.stringify({ a: 3 }), ''].join(
    '\n',
  );
  assert.deepEqual(parseTruncationSafeJsonLines(text), [{ a: 1 }, { a: 3 }]);
});

test('parseTruncationSafeJsonLines: empty/undefined input yields an empty array, never throws', () => {
  assert.deepEqual(parseTruncationSafeJsonLines(''), []);
  assert.deepEqual(parseTruncationSafeJsonLines(undefined), []);
});

// --- pure: parseLedgerEvents (truncation safety) --------------------------------------------

test('parseLedgerEvents: a well-formed two-file stream separates passed from failed', () => {
  const text =
    JSON.stringify({ file: '/repo/scripts/a.test.mjs', passed: true }) +
    '\n' +
    JSON.stringify({ file: '/repo/scripts/b.test.mjs', passed: false }) +
    '\n';
  const { passed, failed } = parseLedgerEvents(text);
  assert.deepEqual([...passed], ['/repo/scripts/a.test.mjs']);
  assert.deepEqual([...failed], ['/repo/scripts/b.test.mjs']);
});

test('parseLedgerEvents: a truncated LAST line (no terminating newline) is dropped, never green — complete siblings still count', () => {
  const complete = JSON.stringify({ file: '/repo/scripts/a.test.mjs', passed: true }) + '\n';
  const truncated = '{"file":"/repo/scripts/b.test.mjs","pas'; // killed mid-write, no trailing \n
  const { passed, failed } = parseLedgerEvents(complete + truncated);
  assert.deepEqual([...passed], ['/repo/scripts/a.test.mjs']);
  assert.equal(failed.size, 0);
  // The critical property: b never appears in EITHER set — dropped is dropped, not miscounted
  // as a failure either.
});

test('parseLedgerEvents: a truncated line that happens to be valid JSON but incomplete-looking text is still the trailing segment and is dropped', () => {
  // Even a technically-parseable trailing fragment with no terminating '\n' is treated as
  // untrustworthy — the module never inspects WHETHER the last segment parses before dropping
  // it, precisely so a lucky-looking partial write can never sneak through.
  const text = JSON.stringify({ file: '/repo/scripts/a.test.mjs', passed: true }); // no trailing \n at all
  const { passed, failed } = parseLedgerEvents(text);
  assert.equal(passed.size, 0);
  assert.equal(failed.size, 0);
});

test('parseLedgerEvents: a corrupt middle line is skipped without poisoning its siblings', () => {
  const text = [
    JSON.stringify({ file: '/repo/scripts/a.test.mjs', passed: true }),
    'not valid json at all {{{',
    JSON.stringify({ file: '/repo/scripts/c.test.mjs', passed: true }),
    '',
  ].join('\n');
  const { passed } = parseLedgerEvents(text);
  assert.deepEqual([...passed].sort(), ['/repo/scripts/a.test.mjs', '/repo/scripts/c.test.mjs']);
});

test('parseLedgerEvents: a line missing required fields is skipped', () => {
  const text = [
    JSON.stringify({ file: '/repo/scripts/a.test.mjs' }), // no `passed`
    JSON.stringify({ passed: true }), // no `file`
    JSON.stringify({ file: 42, passed: true }), // wrong type
    '',
  ].join('\n');
  const { passed, failed } = parseLedgerEvents(text);
  assert.equal(passed.size, 0);
  assert.equal(failed.size, 0);
});

test('parseLedgerEvents: empty input yields empty sets, never throws', () => {
  const { passed, failed } = parseLedgerEvents('');
  assert.equal(passed.size, 0);
  assert.equal(failed.size, 0);
  const undef = parseLedgerEvents(undefined);
  assert.equal(undef.passed.size, 0);
});

// --- pure: toPosixRelative ---------------------------------------------------------------------

test('toPosixRelative: normalizes a nested path to a forward-slash repo-relative string', () => {
  const root = join(tmpdir(), 'battery-ledger-posix-root');
  const abs = join(root, 'scripts', 'sub', 'a.test.mjs');
  assert.equal(toPosixRelative(root, abs), 'scripts/sub/a.test.mjs');
});

// --- fs: the read-only ledger-dir readers (heavy-test-files.mjs's inputs) -----------------------

function freshLedgerDir(prefix = 'battery-ledger-fs-') {
  return resolveLedgerDir(mkdtempSync(join(tmpdir(), prefix)));
}

const KEY_A = 'a'.repeat(32);
const KEY_B = 'b'.repeat(32);

function writeEntry(dir, key, entry) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${key}.json`), JSON.stringify(entry));
}

test('resolveLedgerDir: .scratch/gate-ledgers under the given root', () => {
  assert.equal(resolveLedgerDir(join('r', 'x')), join('r', 'x', '.scratch', 'gate-ledgers'));
});

test('readDurations: a live entry yields its well-formed durations; junk values are dropped', () => {
  const dir = freshLedgerDir();
  writeEntry(dir, KEY_A, {
    iso: ISO,
    durations: { 'scripts/a.test.mjs': 1234, 'scripts/b.test.mjs': -1, 'scripts/c.test.mjs': 'x' },
  });
  assert.deepEqual(readDurations(dir, KEY_A, at(1)), { 'scripts/a.test.mjs': 1234 });
  assert.deepEqual(readDurations(dir, KEY_B, at(1)), {}, 'an unwritten key reads as empty');
});

test('readDurations: an expired, future-dated, corrupt or malformed-key entry reads as empty', () => {
  const dir = freshLedgerDir();
  writeEntry(dir, KEY_A, { iso: ISO, durations: { 'scripts/a.test.mjs': 1 } });
  assert.deepEqual(readDurations(dir, KEY_A, at(DEFAULT_TTL_MIN + 1)), {}, 'expired');
  assert.deepEqual(readDurations(dir, KEY_A, at(-1)), {}, 'stamped in the future');
  writeFileSync(join(dir, `${KEY_B}.json`), '{not json');
  assert.deepEqual(readDurations(dir, KEY_B, at(1)), {}, 'corrupt');
  assert.deepEqual(readDurations(dir, 'not-a-key', at(1)), {}, 'malformed key');
});

test('listLedgerKeys / entryIso: only <32-hex>.json names count; a missing dir or entry is empty', () => {
  const dir = freshLedgerDir();
  assert.deepEqual(listLedgerKeys(dir), [], 'missing dir');
  writeEntry(dir, KEY_A, { iso: ISO });
  writeFileSync(join(dir, 'notes.txt'), 'x');
  mkdirSync(join(dir, 'pytest'), { recursive: true });
  assert.deepEqual(listLedgerKeys(dir), [KEY_A]);
  assert.equal(entryIso(dir, KEY_A), ISO);
  assert.equal(entryIso(dir, KEY_B), '');
});

// =================================================================================================
// EMPIRICAL — re-verifies, against the REAL node:test runner, the two facts
// battery-ledger-reporter.mjs's header pins. Run these with `node --test` directly (never faked).
// =================================================================================================

function fixtureDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

// This whole file runs under `node --test` itself, which sets NODE_TEST_CONTEXT=child-v8 in ITS
// OWN env — inherited by default into any child spawnSync/spawn call. A NESTED `node --test`
// that inherits it mistakes itself for an IPC child of the OUTER runner and silently reports
// success without running anything at all (verified live: dest-file-exists but zero events —
// exactly the pre-push hook's own documented reason for defensively unsetting this same var
// before its real battery invocation). Every real `node --test` child spawned below strips it.
function childEnv() {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

function writePassFile(dir, name) {
  writeFileSync(
    join(dir, name),
    "import test from 'node:test';\nimport assert from 'node:assert';\n" +
      `test('${name} passes', () => { assert.equal(1, 1); });\n`,
  );
}

function writeFailFile(dir, name) {
  writeFileSync(
    join(dir, name),
    "import test from 'node:test';\nimport assert from 'node:assert';\n" +
      `test('${name} fails', () => { assert.equal(1, 2); });\n`,
  );
}

function writeCrashFile(dir, name) {
  writeFileSync(join(dir, name), "throw new Error('boom at import time');\n");
}

function writeSlowFile(dir, name, ms) {
  writeFileSync(
    join(dir, name),
    "import test from 'node:test';\nimport assert from 'node:assert';\n" +
      `test('${name} slow', async () => { await new Promise((r) => setTimeout(r, ${ms})); assert.equal(1, 1); });\n`,
  );
}

// Runs `node --test` with ONLY the ledger reporter attached (no spec/tap), against `files`
// (relative names), from cwd=dir — the exact invocation shape the pre-push hook and
// done-worktree's preflight both use (repo-relative test paths). Returns the reporter's raw
// destination-file text.
function runReporterOnly(dir, files, { absolute = false } = {}) {
  const dest = join(dir, 'ledger-events.jsonl');
  const targets = absolute ? files.map((f) => join(dir, f)) : files;
  const r = spawnSync(
    process.execPath,
    ['--test', `--test-reporter=${REPORTER}`, `--test-reporter-destination=${dest}`, ...targets],
    { cwd: dir, encoding: 'utf8', env: childEnv() },
  );
  // node --test exits 0 (all passed) or 1 (a test failed) — both are real runs this helper's
  // callers assert against. ANY other exit is the harness itself failing to start (a reporter that
  // will not load, a bad flag), which produces an empty destination file and would otherwise
  // surface as an unreadable "expected 1, got 0" on the caller's line with the actual cause
  // discarded on the child's stderr. Fail here instead, quoting it.
  if (r.status !== 0 && r.status !== 1) {
    throw new Error(
      `nested \`node --test\` failed to start (status ${r.status}, signal ${r.signal}). ` +
        `stderr:\n${r.stderr || '(empty)'}`,
    );
  }
  return { out: existsSync(dest) ? readFileSync(dest, 'utf8') : '', status: r.status };
}

test('EMPIRICAL: relative invocation — the reporter emits exactly one green line per file (nested describe + top-level tests aggregate correctly)', () => {
  const dir = fixtureDir('battery-ledger-empirical-rel-');
  try {
    writePassFile(dir, 'ok.test.mjs');
    writeFailFile(dir, 'bad.test.mjs');
    const { out } = runReporterOnly(dir, ['ok.test.mjs', 'bad.test.mjs']);
    const { passed, failed, durations } = parseLedgerEvents(out);
    assert.equal(passed.size, 1);
    assert.equal(failed.size, 1);
    assert.ok([...passed][0].endsWith('ok.test.mjs'));
    assert.ok([...failed][0].endsWith('bad.test.mjs'));
    // plan 4236 T5: every file line carries its own wall time (a finite, non-negative ms figure)
    assert.equal(durations.size, 2);
    for (const ms of durations.values()) assert.ok(Number.isInteger(ms) && ms >= 0, String(ms));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('EMPIRICAL: absolute invocation — the same one-line-per-file contract holds (name===file coincidentally true, must not be RELIED on)', () => {
  const dir = fixtureDir('battery-ledger-empirical-abs-');
  try {
    writePassFile(dir, 'ok.test.mjs');
    const { out } = runReporterOnly(dir, ['ok.test.mjs'], { absolute: true });
    const { passed } = parseLedgerEvents(out);
    assert.equal(passed.size, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('EMPIRICAL: a file that crashes at import time (registers zero tests) still gets a false-passed wrapper line, not silence', () => {
  const dir = fixtureDir('battery-ledger-empirical-crash-');
  try {
    writeCrashFile(dir, 'crash.test.mjs');
    writePassFile(dir, 'ok.test.mjs');
    const { out } = runReporterOnly(dir, ['crash.test.mjs', 'ok.test.mjs']);
    const { passed, failed } = parseLedgerEvents(out);
    assert.equal(passed.size, 1);
    assert.equal(failed.size, 1);
    assert.ok([...failed][0].endsWith('crash.test.mjs'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('EMPIRICAL: a SIGKILLed run leaves ALREADY-COMPLETED files intact and writes no verdict — only a `started` line — for the file still in flight', async () => {
  const dir = fixtureDir('battery-ledger-empirical-kill-');
  let child = null;
  try {
    writePassFile(dir, 'fast.test.mjs');
    writeSlowFile(dir, 'slow.test.mjs', 8000);
    const dest = join(dir, 'ledger-events.jsonl');
    child = spawn(
      process.execPath,
      [
        '--test',
        `--test-reporter=${REPORTER}`,
        `--test-reporter-destination=${dest}`,
        'fast.test.mjs',
        'slow.test.mjs',
      ],
      // stderr is PIPED, never 'ignore': this case deliberately kills the child, so the child's own
      // exit reason is the only evidence distinguishing "killed mid-flight, as designed" from "died
      // at startup and the kill hit a corpse". Discarding it cost ~90 minutes of a wedged battery.
      { cwd: dir, stdio: ['ignore', 'ignore', 'pipe'], env: childEnv() },
    );
    let childErr = '';
    child.stderr.on('data', (c) => {
      childErr += c;
    });
    // Subscribe BEFORE the wait, never after the kill, and settle on 'error' as well as 'exit'.
    // 'exit' fires once and is not replayed to a late subscriber, so
    // `await new Promise((r) => child.on('exit', r))` written after a delay is an unbounded hang
    // whenever the child is already gone — and `node --test` runs with no per-test timeout, so that
    // hang never resolves, never fails, and stalls the whole battery (and therefore every land
    // gated on it) instead of reporting anything. That is the shape that actually fired here: the
    // reporter specifier was unloadable on Windows, the child died in milliseconds, and its 'exit'
    // was emitted into a fixed sleep with nobody listening.
    //
    // 'error' is the OTHER way this waits forever: a spawn that fails outright (ENOENT, EPERM) may
    // emit 'error' and never 'exit' at all, and a ChildProcess 'error' with no listener is an
    // uncaught exception besides. Settling on either event makes both paths terminate.
    let spawnError = null;
    const exited = new Promise((r) => {
      child.once('exit', (code, signal) => r({ code, signal }));
      child.once('error', (err) => {
        spawnError = err;
        r({ code: null, signal: null });
      });
    });
    // Wait on the EVIDENCE, not on a fixed delay: poll until fast.test.mjs's green line has actually
    // reached the ledger. A hard-coded sleep has to be simultaneously long enough for the fast file
    // under Windows process-start contention and short enough to stay inside slow.test.mjs's 8s
    // window; under parallel-session load that is not a safe margin, and getting it wrong makes an
    // unrelated land go red with a confusing "expected exactly fast.test.mjs to be green". Polling
    // needs no margin at all — it proceeds the moment the premise is true.
    const deadline = 6000; // still well inside slow.test.mjs's 8s, so it is guaranteed in flight
    const startedAt = process.hrtime.bigint();
    const elapsedMs = () => Number(process.hrtime.bigint() - startedAt) / 1e6;
    // plan 4421: also wait for slow.test.mjs's own `started` line — on a one-core box node's
    // default width is 1, so that file is only dequeued AFTER fast.test.mjs completes, and the kill
    // must not race its line to disk.
    const premiseMet = () => {
      const ev = parseLedgerEvents(existsSync(dest) ? readFileSync(dest, 'utf8') : '');
      return ev.passed.size > 0 && [...ev.started].some((f) => f.endsWith('slow.test.mjs'));
    };
    while (
      elapsedMs() < deadline &&
      !spawnError &&
      child.exitCode === null &&
      child.signalCode === null &&
      !premiseMet()
    ) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(
      spawnError,
      null,
      `the child failed to spawn: ${spawnError && spawnError.message}`,
    );
    // The premise of the case, asserted rather than assumed: a child that already exited makes the
    // kill a no-op and every assertion below it vacuous.
    assert.equal(
      child.exitCode === null && child.signalCode === null,
      true,
      `the child must still be running when killed (it is what makes slow.test.mjs "in flight"), ` +
        `but it had already exited after ${Math.round(elapsedMs())}ms: ` +
        `code=${child.exitCode} signal=${child.signalCode}. child stderr:\n${childErr || '(empty)'}`,
    );
    child.kill('SIGKILL');
    await exited;
    const out = existsSync(dest) ? readFileSync(dest, 'utf8') : '';
    const parsed = parseLedgerEvents(out);
    const { passed, failed } = parsed;
    assert.equal(passed.size, 1, `expected exactly fast.test.mjs to be green, got: ${out}`);
    assert.ok([...passed][0].endsWith('fast.test.mjs'));
    assert.equal(
      failed.size,
      0,
      'the killed slow file must never read as a failure either — just absent',
    );
    // plan 4421: …but it DID leave a trace — the `started` line the real reporter wrote when node
    // handed it a slot: started, with no verdict.
    const stalled = [...parsed.started].filter((f) => !passed.has(f) && !failed.has(f));
    assert.equal(stalled.length, 1, `expected exactly slow.test.mjs to be stalled, got: ${out}`);
    assert.ok(stalled[0].endsWith('slow.test.mjs'));
  } finally {
    // The child outlives a THROWN assertion: every assertion above runs while it is deliberately
    // still alive, so an early failure would otherwise leak a live `node --test` (plus its own
    // workers) into the rest of the battery, competing for the same CPU the load-flake triage in
    // CLAUDE.md already warns about. Unconditional and idempotent — killing an exited child is a
    // no-op, and this is the only exit path the test has.
    if (child) child.kill('SIGKILL');
    // Cleanup must never decide this case's verdict. Windows refuses to remove a directory any live
    // process still holds open, SIGKILL is asynchronous, and `node --test` runs each target file in
    // its OWN worker process — killing the parent does not reap those workers, which keep `dir` as
    // their cwd for a few more milliseconds. So a plain rmSync races them and throws EPERM AFTER
    // every assertion above has already passed, turning a green case red (and, in a full battery,
    // blocking a land) over nothing. The retries normally win; a fixture dir that outlives them is
    // inert in the OS temp dir — and is in fact what made the original hang diagnosable, since the
    // surviving battery-ledger-empirical-kill-* dirs are what pinpointed the wedged case.
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch (err) {
      console.error(
        `battery-ledger.test: fixture dir left behind (harmless) — ${dir}: ${err.code || err.message}`,
      );
    }
  }
});

test('EMPIRICAL: three simultaneous --test-reporter pairs (spec+tap+ledger) never trip MaxListenersExceededWarning, and spec output is unaffected', () => {
  const dir = fixtureDir('battery-ledger-empirical-listeners-');
  try {
    writePassFile(dir, 'ok.test.mjs');
    const tapDest = join(dir, 'tap.out');
    const ledgerDest = join(dir, 'ledger.out');
    const r = spawnSync(
      process.execPath,
      [
        '--test',
        '--test-reporter=spec',
        '--test-reporter-destination=stdout',
        '--test-reporter=tap',
        `--test-reporter-destination=${tapDest}`,
        `--test-reporter=${REPORTER}`,
        `--test-reporter-destination=${ledgerDest}`,
        'ok.test.mjs',
      ],
      { cwd: dir, encoding: 'utf8', env: childEnv() },
    );
    assert.doesNotMatch(r.stdout + r.stderr, /MaxListenersExceededWarning/);
    assert.match(r.stdout, /ok\.test\.mjs passes/);
    assert.ok(existsSync(ledgerDest));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// plan 8297: the failed line carries the file's first failure text. Read the raw lines, since
// parseLedgerEvents drops the field.
const failureLines = (out) => {
  const found = {};
  for (const event of parseTruncationSafeJsonLines(out)) {
    if (event.failureLine === undefined) continue;
    assert.equal(event.passed, false, JSON.stringify(event));
    found[event.file.split(/[\\/]/).pop()] ??= event.failureLine;
  }
  return found;
};

function writeSource(dir, name, ...lines) {
  writeFileSync(join(dir, name), lines.join('\n') + '\n');
}

test('EMPIRICAL: a failed line carries the first failure text of a failed test, and of a file that cannot load', () => {
  const dir = fixtureDir('battery-ledger-empirical-text-');
  try {
    const head = "import { test, describe, before } from 'node:test';";
    // Runs first and stays slow, so node holds back the other files' output: their `test:stderr`
    // then arrives after their own `test:complete`.
    writeSlowFile(dir, '0slow.test.mjs', 1500);
    writeSource(
      dir,
      'assert.test.mjs',
      head,
      "console.error('Error: a logged line beside a failed test');",
      "describe('g', () => { test('t', () => { throw new TypeError('  inner boom\\nsecond'); }); });",
      "test('later', () => { throw new Error('later boom'); });",
    );
    writeSource(
      dir,
      'hook.test.mjs',
      head,
      "describe('g', () => { before(() => { throw new Error('hook boom'); }); test('x', () => {}); });",
    );
    writeSource(dir, 'load.test.mjs', "import './missing-module.mjs';");
    writeSource(dir, 'silent.test.mjs', "console.error('no reason given');", 'process.exit(3);');
    writeSource(
      dir,
      'warns.test.mjs',
      head,
      "console.error('Error: only a warning');",
      "test('ok', () => {});",
    );
    writeSource(dir, 'long.test.mjs', `throw new RangeError('${'x'.repeat(300)}');`);
    const files = ['0slow', 'assert', 'hook', 'load', 'long', 'silent', 'warns'];
    const { out } = runReporterOnly(
      dir,
      files.map((name) => `${name}.test.mjs`),
    );
    const found = failureLines(out);
    assert.deepEqual(Object.keys(found).sort(), [
      'assert.test.mjs',
      'hook.test.mjs',
      'load.test.mjs',
      'long.test.mjs',
    ]);
    assert.equal(found['assert.test.mjs'], 'inner boom');
    assert.equal(found['hook.test.mjs'], 'hook boom');
    assert.match(found['load.test.mjs'], /^Error \[ERR_MODULE_NOT_FOUND\]: Cannot find module /);
    assert.equal(found['long.test.mjs'], `RangeError: ${'x'.repeat(188)}`);
    const { passed, failed } = parseLedgerEvents(out);
    assert.equal(passed.size, 2);
    assert.equal(failed.size, 5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── defaultNonTtyReporter: the version→reporter mapping ───────────────────────────────────────
// Relocated here from done-worktree-lib.test.mjs by plan 3962 Decision 5, alongside
// defaultNonTtyReporter() itself. The AGREEMENT with node's real behaviour is pinned
// empirically just below, against whichever node actually runs. What is unit-testable here —
// and what that empirical test cannot reach, since one process runs one node — is the mapping
// ACROSS versions: this repo runs node 22 on the Linux cloud drains and node 24 locally, and a
// stand-in that is right on only one of them is the exact defect this function replaced (a
// hard-coded 'tap', proven on 22, failing every local battery on 24 and therefore blocking
// every local land).
test('defaultNonTtyReporter: tap through node 22, spec from node 23 on — both of this repo runtimes', () => {
  assert.equal(defaultNonTtyReporter('v22.22.2'), 'tap', 'the cloud-drain node');
  assert.equal(defaultNonTtyReporter('v24.14.1'), 'spec', 'the local Windows node');
  // The boundary itself, from both sides — node 23.0.0 is the release that made spec the default
  // for every stdout shape, so an off-by-one here silently garbles a diagnostic on one runtime.
  assert.equal(defaultNonTtyReporter('v22.0.0'), 'tap');
  assert.equal(defaultNonTtyReporter('v23.0.0'), 'spec');
  // Forward-compatible, and never throws on junk: an unreadable version degrades to the answer that
  // is correct for every node from 23 on, rather than to the one that is now historical.
  assert.equal(defaultNonTtyReporter('v99.1.0'), 'spec');
  assert.equal(defaultNonTtyReporter('not-a-version'), 'spec');
  // No argument at all reads the running node, which is how the caller uses it.
  assert.equal(defaultNonTtyReporter(), defaultNonTtyReporter(process.version));
});

// plan 3223 (re-review finding B/CONFIRMED): done-worktree.mjs's ledger-active reporter pair
// (runFullBatteryPreflight, `--test-reporter=tap --test-reporter-destination=stdout` alongside the
// ledger reporter — see that function's own header comment) hard-codes 'tap' as "what node's
// IMPLICIT default reporter renders on a non-TTY piped stdout", so the preflight's diagnostic
// out/tail capture keeps reading today's byte-identical shape once the ledger reporter also has to
// be attached (attaching ANY explicit --test-reporter suppresses node's own implicit default). That
// literal was ALREADY wrong once in this very review round (an earlier fix pinned 'spec', corrected
// only by hand re-verification against the real runtime) and nothing automated pins it — a future
// node upgrade that changes the non-TTY default reporter would silently change the captured
// diagnostic tail's format and only ever surface as a garbled failure excerpt in a hard-to-reproduce
// pre-push/deploy run. This test empirically re-derives node's ACTUAL non-TTY default reporter —
// piped, non-TTY stdout, zero --test-reporter flags — and asserts done-worktree's stand-in AGREES
// with it, so a node upgrade that changes the default fails THIS test loudly instead of degrading a
// diagnostic silently.
//
// It no longer asserts a FIXED shape. Doing so was itself the bug: the answer is node-version
// dependent (`tap` ≤ node 22, `spec` from node 23), so pinning TAP unconditionally passed on the
// node 22 cloud drains that proved it and failed on every node 24 local run — and a failure in the
// full battery blocks every local land. The subject under test is the AGREEMENT between the
// stand-in and the runtime, which is version-independent; the literal never was.
test("EMPIRICAL: done-worktree's stand-in reporter matches node's OWN implicit default on piped (non-TTY) stdout", () => {
  const dir = fixtureDir('battery-ledger-empirical-default-reporter-');
  try {
    writePassFile(dir, 'ok.test.mjs');
    // No --test-reporter flag at all: this is node's OWN implicit-default selection, the exact
    // thing runFullBatteryPreflight's comment claims and this test re-verifies. `spawnSync`'s
    // `stdio: 'pipe'` (the default when `encoding` is set) is itself the non-TTY shape — a real
    // pipe, never a pty — matching runViaTestQueue's own `stdio: ['ignore', 'pipe', 'pipe']`.
    const r = spawnSync(process.execPath, ['--test', 'ok.test.mjs'], {
      cwd: dir,
      encoding: 'utf8',
      env: childEnv(),
    });
    // Classify by the ONE marker that is part of a specification rather than of a rendering style:
    // TAP output must open with its version line. Everything else is 'spec' — the stand-in has
    // exactly two possible values, so a binary test is all the agreement check needs.
    //
    // Deliberately NOT a positive fingerprint of spec (its checkmark glyph, its indentation, its
    // summary lines): those are cosmetic, node changes them between releases, and a classifier that
    // can return "unrecognised" turns a cosmetic upstream tweak into a hard block on every land.
    // The vacuity guard below is what keeps this honest — empty or truncated stdout cannot pass as
    // "not TAP, therefore spec".
    const observed = /^TAP version \d+$/m.test(r.stdout) ? 'tap' : 'spec';
    const FAIL_MESSAGE =
      `node ${process.version}'s non-TTY implicit default reporter renders as '${observed}', but ` +
      `battery-ledger's defaultNonTtyReporter() says '${defaultNonTtyReporter()}'. ` +
      "runFullBatteryPreflight re-attaches that value explicitly to preserve the preflight's " +
      'captured diagnostic shape once the ledger reporter is also attached (see its header comment ' +
      'beside LEDGER_REPORTER), so the two must agree. Fix the mapping in defaultNonTtyReporter, ' +
      'not this test. Got stdout:\n' +
      r.stdout;
    // The vacuity guard runs FIRST: whichever reporter ran, it reported the passing test. Without
    // this, empty stdout would classify as 'spec' and could agree with the stand-in by accident.
    assert.match(r.stdout, /ok\.test\.mjs passes/, FAIL_MESSAGE);
    assert.equal(observed, defaultNonTtyReporter(), FAIL_MESSAGE);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// plan 5383: `_exec` is the execFileSync interface, so the shared fakeExec plugs it directly.
test('resolveMainCheckoutRoot: the shared fakeExec plugs its _exec seam (execFileSync interface)', () => {
  const anchor = join(tmpdir(), 'battery-ledger-main-root');
  const exec = fakeExec({ 'rev-parse': `${join(anchor, '.git')}\n` });
  assert.equal(resolveMainCheckoutRoot('/anywhere', { _exec: exec }), anchor);
  assert.deepEqual(exec.calls, ['rev-parse --path-format=absolute --git-common-dir']);
  const failing = fakeExec({
    'rev-parse': () => {
      throw new Error('fatal: not a git repository');
    },
  });
  const fallback = resolveMainCheckoutRoot('/anywhere', { _exec: failing });
  assert.ok(fallback.length > 0 && fallback !== anchor, 'a git failure falls back, never throws');
});
