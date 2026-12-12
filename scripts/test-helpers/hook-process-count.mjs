// scripts/test-helpers/hook-process-count.mjs: count the processes a hook script starts (plans 6581, 6636, 6928).
//
// A stub named for each program the hook could start goes first on PATH, appends its own name to
// a log, then runs the real program found on the rest of PATH. The log is the process count.
// The hook to run is a parameter (script path plus the interpreter it is run with), so every hook
// test file shares this one counter instead of growing its own copy. Not a test file.
//
// plan 6636: the stub finds its own folder with `cd "${0%/*}" && pwd` and drops every PATH entry
// that is the same directory (`-ef`), never by comparing path strings. MSYS bash on Windows spells
// PATH entries in its own form (`/tmp/wg-stubs-…`), so the old string match against the Windows
// spelling (`E:/Temp/wg-stubs-…`) never hit, `exec node` found the stub again, and one orphaned
// stub chain restarted itself about 97,000 times on 2026-11-24 until it was found. A stub that is
// started a second time anyway refuses with exit 97 instead of looping. Builtins only: `dirname`
// is itself stubbed by default.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bashExe, shellEnv } from '../coord/sh-exec.mjs';
import { trackedMkdtempSync } from './tracked-tmpdir.mjs';

// The programs stubbed by default. A caller whose hook starts others (`tail`, `cut`,
// `powershell`, ...) passes its own list as `names`.
export const STUBBED = ['node', 'cat', 'grep', 'sed', 'tr', 'head', 'git', 'dirname'];
export const STUB_REENTRY_EXIT = 97;
export const STUB_REENTRY_SENTENCE = 'started itself again; its own folder is still on PATH';
// A re-entering stub also writes `reentry:<name>` into the counting log, because a hook may
// throw away the stderr of some calls.
export const STUB_REENTRY_PREFIX = 'reentry:';

const fwd = (p) => p.replace(/\\/g, '/');
const shQuote = (text) => `'${text.replace(/'/g, `'\\''`)}'`;

let defaultMkdtemp;

export function stubScript(name, logPath) {
  const seen = `WG_STUB_SEEN_${name}`;
  const logArg = shQuote(logPath);
  return [
    '#!/usr/bin/env bash',
    `if [ -n "\${${seen}:-}" ]; then`,
    `  echo ${STUB_REENTRY_PREFIX}${name} >> ${logArg}`,
    `  echo "fake ${name} ${STUB_REENTRY_SENTENCE}" >&2`,
    `  exit ${STUB_REENTRY_EXIT}`,
    'fi',
    `export ${seen}=1`,
    `echo ${name} >> ${logArg}`,
    'self=$(cd "${0%/*}" && pwd)',
    'rest=""',
    'IFS=:',
    'for d in $PATH; do [ -n "$d" ] && [ "$d" -ef "$self" ] || rest="${rest:+$rest:}$d"; done',
    'unset IFS',
    'export PATH="$rest"',
    `exec ${name} "$@"`,
    '',
  ].join('\n');
}

// Write one stub per name into binDir, each logging to `log`.
export function writeStubs(binDir, log, names = STUBBED) {
  for (const name of names) {
    writeFileSync(join(binDir, name), stubScript(name, fwd(log)));
    chmodSync(join(binDir, name), 0o755);
  }
}

// Run `hook` with `input` on stdin under the stub PATH and count the process starts.
//   hook        absolute path of the hook script (forward slashes)
//   interpreter program that runs it (default: the bash from sh-exec.mjs); argv is [...args, hook]
//   input       the stdin text (a JSON payload for a PreToolUse hook)
//   cwd         the directory the hook runs in (default: a fresh temp dir)
//   prepareCwd  optional (cwd) => void, run before the hook (e.g. seed `.claude/worktrees/x`)
//   env         base environment (default: process.env); the stub folder goes first on its PATH
//   names       programs to stub (default STUBBED)
//   timeoutMs   the hook run is ended after this long, and the test fails (default 60 s)
//   label       text for the failure message of a re-entering stub
//   mkdtemp     temp-dir maker for the stub folder (default: a tracked one that cleans up)
// Returns { status, stdout, stderr, out, starts, count }: `out` is stdout + "\n" + stderr,
// `starts` the stub log lines in order, `count(name)` how often one program started.
export function runHookCounting({
  hook,
  interpreter,
  args = [],
  input = '',
  cwd,
  prepareCwd,
  env = process.env,
  names = STUBBED,
  // Default bound: the same 60 s as HOOK_RUN_TIMEOUT_MS in scripts/worktree-guard.test.mjs, whose
  // source is the 2026-11-24 measurement kept in the Session decisions of
  // docs/superpowers/plans/archive/6636-Coord-worktree-guard-fake-program-test-can-never-loop-on-windows.md
  // (0.17 to 0.41 s a run, so only a hung run reaches it).
  timeoutMs = 60_000,
  label = '',
  mkdtemp,
} = {}) {
  mkdtemp ??= defaultMkdtemp ??= trackedMkdtempSync();
  cwd ??= mkdtemp(join(tmpdir(), 'wg-count-'));
  if (prepareCwd) prepareCwd(cwd);
  else mkdirSync(join(cwd, '.claude', 'worktrees', 'somewt'), { recursive: true });
  const binDir = mkdtemp(join(tmpdir(), 'wg-stubs-'));
  const log = join(binDir, 'starts.log');
  writeFileSync(log, '');
  writeStubs(binDir, log, names);
  const res = spawnSync(interpreter ?? bashExe(), [...args, hook], {
    timeout: timeoutMs,
    cwd,
    encoding: 'utf8',
    input,
    env: shellEnv(env, [binDir], { name: 'bash' }),
  });
  if (res.error?.code === 'ETIMEDOUT') {
    assert.fail(`the hook run passed ${timeoutMs} ms and was ended`);
  }
  const out = `${res.stdout}\n${res.stderr}`;
  const starts = readFileSync(log, 'utf8').split('\n').filter(Boolean);
  const reentered = starts.filter((s) => s.startsWith(STUB_REENTRY_PREFIX));
  if (reentered.length > 0 || out.includes(STUB_REENTRY_SENTENCE)) {
    assert.fail(`a stub ${STUB_REENTRY_SENTENCE} (${reentered.join(', ')}; ${label}):\n${out}`);
  }
  const count = (name) => starts.filter((s) => s === name).length;
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, out, starts, count };
}
