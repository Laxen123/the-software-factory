// scripts/battery-ledger-reporter.mjs — a node:test CUSTOM REPORTER (plan 3223) that emits one
// JSONL line per completed TEST FILE (not per individual test), for battery-ledger.mjs's `merge`
// command to fold into the persistent green ledger — plus, since plan 4421, one `started` line per
// file as it begins (see THE `started` LINE below). Loaded as a THIRD `--test-reporter` /
// `--test-reporter-destination` pair alongside the pre-existing `spec`→stdout and `tap`→tapfile
// pairs the battery gates already use — never a replacement for either.
//
// WHY A CUSTOM REPORTER AND NOT THE EXISTING TAP HARVEST (plan 3223's pinned empirical finding —
// re-verify with the scratch probes below before trusting this on a future node version, and see
// battery-ledger.test.mjs for the pinned assertions). Measured live on the node version this repo
// actually runs:
//   - `node --test <files> --test-reporter=tap` produces a FLAT stream of per-TEST `ok`/`not ok`
//     lines. A PASSING test's TAP entry carries NO file reference at all — the existing plan-2530/
//     2875 failure harvest works only because a `not ok` entry ALSO carries a `location:
//     '<path>:<line>:<col>'` diagnostic, which a passing test never emits. TAP genuinely cannot
//     carry the per-file PASS signal this ledger needs.
//   - The node:test CUSTOM REPORTER event stream can. Every `test:complete` event's `data.file`
//     is the absolute path node resolved for that test. There is a real, distinct per-FILE
//     completion event: node wraps every test FILE in an implicit top-level test (`nesting: 0`)
//     whose `passed` is the AND of everything the file registered — present even for a file that
//     registers zero tests, or one that throws at import time before registering any (verified).
//
// IDENTIFYING THE FILE-LEVEL EVENT — the correction to the plan's own pinned finding. The plan's
// note assumed `data.name === data.file` picks out the file-level wrapper. That holds ONLY when
// node is invoked with an ABSOLUTE test-file path. This repo's actual invocations (the pre-push
// hook's `"$@"`, done-worktree's `listScriptsTestFiles` output) are REPO-RELATIVE
// (`scripts/<name>.test.mjs`) — and empirically, the wrapper's `data.name` is the EXACT ARGV STRING
// node received for that file (relative when invoked relatively, absolute when invoked
// absolutely), while `data.file` is ALWAYS the resolved absolute path. So `name === file` is
// FALSE for every real invocation this reporter will ever see. The robust, invocation-agnostic
// test verified instead:
//
//     resolve(process.cwd(), event.data.name) === event.data.file
//
// This holds because the wrapper's `name` IS whatever arg was passed on the command line, and
// `file` IS that same arg resolved against the SAME cwd this reporter itself observes (same
// process — no IPC boundary to cross). A real subtest's `name` is a human description ("passes
// the postal-code check"), which resolved against cwd essentially never coincides with the file's
// own absolute path. Verified across: absolute invocation, relative invocation, a file with zero
// tests, a file with a top-level test PLUS a nested `describe`, and a file that throws at import
// time before registering anything — exactly one `isWrapper` event per file in every case, with
// `passed` correctly aggregating (verified false for both "a top-level test failed" and "the file
// crashed on import").
//
// THE MaxListenersExceededWarning FIX. Adding a THIRD `--test-reporter`/`--test-reporter-
// destination` pair pushes the shared TestsStream's listener count past Node's default cap of 10,
// which prints "(node:PID) MaxListenersExceededWarning: ... 11 end listeners added" to STDERR —
// verified: two reporters (today's spec+tap) never trip it, three does. That warning would land
// in the pre-push hook's spec→stdout stream (piped through `tee`, so fully developer-visible) on
// EVERY battery run once this reporter is wired in — pure noise on a hot path. `setMaxListeners`
// below (Node's own top-level `node:events` API, not `EventEmitter.prototype.setMaxListeners`,
// since this module never gets a handle to the actual internal stream object) raises the process-
// wide default BEFORE the stream's listener count is checked; verified live that this fully
// suppresses the warning with no other observable change to spec's output.
//
// CONTRACT WITH battery-ledger.mjs: this file's ONLY output is a stream of complete JSON lines,
// each either `{"file":"<absolute path>","passed":<bool>,"durationMs":<n>}\n` (the file FINISHED;
// a failed one may carry `failureLine`, see THE `failureLine` FIELD)
// or `{"file":"<absolute path>","started":true}\n` (plan 4421: the file BEGAN) — see that module's
// `parseLedgerEvents` for the reader half (including its truncation-safety handling of a
// SIGKILLed run's in-flight line).
//
// THE `started` LINE (plan 4421). A file the chunk cap kills mid-run never reaches its
// `test:complete`, so before this line it left no trace at all and the ledger could not tell
// "never started" from "started and never finished" — the second is the file that holds a
// `--test-concurrency` slot round after round (plan 3318's stalled-last fix, which until now only
// the pytest half had). node:test emits `test:dequeue` for the same file-level wrapper the moment
// that file is handed a slot — verified on node v24.14.1: one wrapper dequeue per file, in argv
// order, the next file's dequeue arriving only when a slot frees under `--test-concurrency=1` —
// and the SAME `resolve(cwd, name) === file` test picks it out (a subtest's own dequeue carries
// its human-readable name). A node that emits no wrapper dequeue simply writes no `started`
// lines, which reads downstream as "nothing stalled": today's order. The line carries no `passed`
// key on purpose, so every existing `passed`-keyed reader (the green merge, `events-count`, the
// land's failure harvest) skips it without a code change.
// THE `failureLine` FIELD (plan 8297). A failed line carries the file's first failure text, one
// trimmed line, so nobody copies another file's text into a red list. It is the first failed
// test's error (a suite that only reports its subtests, and a test cancelled by its parent, say
// nothing about the cause). A file with no failed test inside takes its first stderr line that
// names an Error. Measured 2026-12-22 on node v24.22.0, repeating plan 8297's Node 22 checks:
//   - the inner failed test's events arrive before the file's own `test:fail`, and its
//     `test:complete` also before the file's own `test:complete`;
//   - a file that cannot load sends its error only as `test:stderr` (the file's own error is just
//     "test failed"), and `data.file` there is the ARGV STRING, not the absolute path;
//   - with several files running, `test:complete` is sent as things happen but `test:stderr` and
//     `test:fail` wait for the file's turn in report order, so stderr can arrive AFTER the file's
//     own `test:complete`. The verdict line is still written at once (a killed run keeps it); when
//     the text comes later, a second failed line adds it at the file's own `test:fail`.
// This reporter performs NO fs reads, NO key derivation, NO merge logic — it only observes the
// live test:complete stream and yields text; node's own `--test-reporter-destination` plumbing is
// what makes those yields land on disk incrementally (the same mechanism the pre-existing tapfile
// already depends on for its own truncation-tolerant harvest).

import { setMaxListeners } from 'node:events';
import { resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';

setMaxListeners(20);

// The one rule for a failure line, shared with full-suite-failed-files.mjs: the first non-empty
// line, without colour codes, at most 200 characters (the Vitest reader's bound since plan 7153).
export function firstFailureLine(message) {
  const line = stripVTControlCharacters(message)
    .split(/\r\n?|\n/)
    .map((line) => line.trim())
    .find(Boolean);
  return line?.slice(0, 200) ?? '';
}

// `Error: …`, `TypeError: …`, `Error [ERR_MODULE_NOT_FOUND]: …`; not a `…Warning:` line.
const NAMES_AN_ERROR = /Error(?: \[\w+\])?:/;
// plan 8297: these two repeat what another entry failed with, so they are never the cause.
const NOT_A_CAUSE = new Set(['subtestsFailed', 'cancelledByParent']);

function errorText(error) {
  const cause = error?.cause;
  const message = cause?.message ?? (typeof cause === 'string' ? cause : error?.message);
  return typeof message === 'string' ? firstFailureLine(message) : '';
}

export default async function* batteryLedgerReporter(source) {
  const open = new Map(); // file → { testFailed, testLine, stderrLine }, until its text is settled
  const settled = new Set(); // files that need no more text: late stderr is ignored
  const stateOf = (file) => {
    if (!open.has(file)) open.set(file, { testFailed: false, testLine: '', stderrLine: '' });
    return open.get(file);
  };
  const failureLineOf = (file) => {
    const state = open.get(file);
    return (state?.testFailed ? state.testLine : state?.stderrLine) || undefined;
  };
  const settle = (file) => {
    open.delete(file);
    settled.add(file);
  };

  for await (const event of source) {
    const data = event.data;
    if (typeof data?.file !== 'string') continue;
    if (event.type === 'test:stderr') {
      const file = resolve(process.cwd(), data.file);
      if (settled.has(file) || typeof data.message !== 'string') continue;
      const line = data.message.split(/\r?\n/).find((text) => NAMES_AN_ERROR.test(text));
      if (line) stateOf(file).stderrLine ||= firstFailureLine(line);
      continue;
    }
    if (!['test:complete', 'test:dequeue', 'test:fail'].includes(event.type)) continue;
    const { name, file, details } = data;
    if (typeof name !== 'string') continue;
    // See the module header: the file-level wrapper's `name` is the exact invocation string for
    // that file, so resolving it against THIS process's own cwd reproduces node's own resolution
    // of `file` — a real subtest's human-readable `name` essentially never does.
    const isFile = data.nesting === 0 && resolve(process.cwd(), name) === file;
    if (!isFile) {
      if (event.type !== 'test:complete' || details?.passed !== false || data.todo !== undefined) {
        continue;
      }
      const state = stateOf(file);
      state.testFailed = true;
      if (!NOT_A_CAUSE.has(details.error?.failureType)) {
        state.testLine ||= errorText(details.error);
      }
      continue;
    }
    if (event.type === 'test:dequeue') {
      // plan 4421: the file has a slot and is starting — see the `started` LINE header above.
      yield `${JSON.stringify({ file, started: true })}\n`;
      continue;
    }
    if (event.type === 'test:fail') {
      // The file's own entry, after all of its output: add the text its verdict line lacked.
      const failureLine = settled.has(file) ? undefined : failureLineOf(file);
      if (failureLine) yield `${JSON.stringify({ file, passed: false, failureLine })}\n`;
      settle(file);
      continue;
    }
    // plan 4236 T5: the file's own wall time rides along (additive — every reader keys on
    // `file`/`passed` and ignores the rest), so a heavy single-file question has data to answer
    // from instead of ad-hoc logs. Absent when node reports no finite duration.
    const ms = Number(details?.duration_ms);
    const durationMs = Number.isFinite(ms) && ms >= 0 ? Math.round(ms) : undefined;
    const passed = !!details?.passed;
    const failureLine = passed ? undefined : failureLineOf(file);
    yield `${JSON.stringify({ file, passed, durationMs, failureLine })}\n`;
    if (passed || failureLine) settle(file);
  }
}
