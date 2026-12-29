#!/usr/bin/env node
// scripts/sol-run.mjs — progress watchdog for a long-running Sol `codex exec`
// dispatch (plan 3912). It has deliberately NO wall-clock deadline: only a
// complete absence of log and matching rollout growth can trigger a resume.
// Exit codes: 0 = child succeeded; a non-zero child code = child failed;
// 3 (STALLED_OUT) = resume allowance exhausted; 4 (KILL_FAILED) = the stalled
// process tree could not be confirmed dead, so resume was refused; 5
// (INTERNAL_ERROR) = the wrapper could not start or supervise the child.
//
// Usage:
//   node scripts/sol-run.mjs --model gpt-6.2-sol --sandbox danger-full-access \
//     --cwd <worktree> --prompt-file <prompt.txt> --log <dispatch.log>
// Optional: --quiet-min 10 (default), --max-resumes 3, --sessions-dir <dir>.

import {
  createWriteStream,
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import {
  CodexAccountError,
  codexHomeFor,
  codexHookTrustArgs,
  codexHttpsArgs,
  describeCodexAccount,
  ensureCodexBootstrap,
  resolveCodexAccount,
  resolveCodexBin,
  stripApiKeys,
} from './codex-transport.mjs';
import { coordinationSessionId } from './coord-session-id.mjs';
import {
  confirmTreeDead,
  killProcessTree,
  snapshotDescendants,
  spawnWithTreeKill,
  waitForExit,
} from './kill-tree.mjs';

const DEFAULT_QUIET_MS = 10 * 60_000;
const DEFAULT_POLL_MS = 30_000;
const KILL_GRACE_MS = 2_000;
// Exported so sol-run.test.mjs can assert the tree confirm is handed this
// SAME budget (D5, plan 3929 review round 1) instead of re-typing the
// literal 5000 and letting the two silently drift apart again.
export const KILL_CONFIRM_MS = 5_000;
export const MAX_IDENTITY_BYTES = 256 * 1024;
export const STALLED_OUT = 3;
export const KILL_FAILED = 4;
export const INTERNAL_ERROR = 5;

function usage(message) {
  if (message) process.stderr.write(`sol-run: ${message}\n`);
  process.stderr.write(
    'Usage: node scripts/sol-run.mjs --model <model> [--effort <level>] (--sandbox <mode> | --cloud [--sandbox read-only]) --cwd <dir> ' +
      '--prompt-file <file> --log <file> [--quiet-min 10] [--max-resumes 3]\n' +
      'Exit codes: child status, 3 stalled, 4 kill confirmation failed, 5 internal/startup error.\n',
  );
  return 2;
}

export function parseArgs(argv, env = process.env) {
  const out = {
    quietMs: DEFAULT_QUIET_MS,
    pollMs: DEFAULT_POLL_MS,
    maxResumes: 3,
    killFn: killProcessTree,
    confirmFn: waitAfterForceKill,
    confirmTreeFn: confirmTreeDead,
    nowFn: () => performance.now(),
  };
  const valueFlags = new Map([
    ['--model', 'model'],
    ['--effort', 'effort'],
    ['--sandbox', 'sandbox'],
    ['--cwd', 'cwd'],
    ['--prompt-file', 'promptFile'],
    ['--log', 'logFile'],
    ['--sessions-dir', 'sessionsDir'],
    ['--fake-child', 'fakeChild'],
    ['--quiet-ms', 'quietMs'],
    ['--poll-ms', 'pollMs'],
    ['--max-resumes', 'maxResumes'],
  ]);
  // Sanctioned cloud shape (plan 4456): danger-full-access for a writer, and only the
  // per-dispatch flags, so the allow-listed `--cloud` prefix cannot be stretched to pick the
  // test hook or a different stall watch. The one sandbox it takes is `read-only`, which only
  // narrows the run: a cloud review starts that way (plan 8822).
  const cloud = argv.includes('--cloud');
  const cloudFlags = new Set(['--model', '--effort', '--cwd', '--prompt-file', '--log']);
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--cloud') continue;
    const readOnlySandbox = flag === '--sandbox' && argv[i + 1] === 'read-only';
    if (cloud && !cloudFlags.has(flag) && !readOnlySandbox) {
      throw new Error(
        `--cloud refuses ${flag} (it takes only --model, --effort, --cwd, --prompt-file, --log and --sandbox read-only; without a sandbox it runs danger-full-access)`,
      );
    }
    if (flag === '--quiet-min') {
      out.quietMs = Number(argv[++i]) * 60_000;
      continue;
    }
    const key = valueFlags.get(flag);
    if (!key || argv[i + 1] == null) throw new Error(`unknown or incomplete option ${flag}`);
    out[key] = key.endsWith('Ms') || key === 'maxResumes' ? Number(argv[++i]) : argv[++i];
  }
  if (cloud) out.sandbox ??= 'danger-full-access';
  if (out.effort != null && !/^(low|medium|high|xhigh|max)$/.test(out.effort))
    throw new Error(`--effort must be low, medium, high, xhigh or max, not ${out.effort}`);
  for (const key of ['model', 'sandbox', 'cwd', 'promptFile', 'logFile']) {
    if (!out[key])
      throw new Error(`missing --${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`);
  }
  if (
    !(out.quietMs > 0 && Number.isFinite(out.quietMs)) ||
    !(out.pollMs > 0 && Number.isFinite(out.pollMs)) ||
    !Number.isInteger(out.maxResumes) ||
    out.maxResumes < 0
  ) {
    throw new Error(
      'quiet window and poll interval must be positive; max resumes must be a non-negative integer',
    );
  }
  out.cwd = resolve(out.cwd);
  out.promptFile = resolve(out.promptFile);
  out.logFile = resolve(out.logFile);
  // plan 5588: the CODEX_ACCOUNT switch picks the Codex home the writer runs under, and with it
  // the sessions directory its rollouts land in, so the stall watch reads the same folder. A bad
  // account name throws a CodexAccountError, which main() reports as a startup failure. The fake
  // child never spawns codex, so it never needs an account.
  out.codexAccount = out.fakeChild
    ? { account: null, home: null, source: 'unset', env, args: [] }
    : resolveCodexAccount({ env });
  out.sessionsDir = resolve(
    out.sessionsDir ??
      join(out.codexAccount.home ?? env.CODEX_HOME ?? join(homedir(), '.codex'), 'sessions'),
  );
  if (out.fakeChild && env.SOL_RUN_TEST_KILL_FAILURE === '1') out.confirmFn = async () => false;
  return out;
}

export function rolloutFiles(root, readDirectory = readdirSync) {
  if (!existsSync(root)) return [];
  const found = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = readDirectory(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name)) found.push(path);
    }
  };
  walk(root);
  return found;
}

export function rolloutForThread(sessionsDir, threadId) {
  if (!threadId) return null;
  const suffix = `-${threadId}.jsonl`;
  for (const path of rolloutFiles(sessionsDir)) {
    if (!path.endsWith(suffix)) continue;
    let stat;
    try {
      stat = statSync(path);
    } catch {
      continue;
    }
    return { path, size: stat.size };
  }
  return null;
}

function size(path) {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

export function childCommand(options, resume, sessionId) {
  if (options.fakeChild) {
    return {
      command: process.execPath,
      args: [
        options.fakeChild,
        resume ? 'resume' : 'start',
        options.sessionsDir,
        options.cwd,
        sessionId ?? '--last',
      ],
      input: resume ? null : readFileSync(options.promptFile, 'utf8'),
    };
  }
  // plan 3958 review (key 10k7z8u): pass `options.cwd` (the repo Sol is running against) so
  // codexHookTrustArgs' own default resolves the CONFIGURED codex-auth env var name for that
  // repo, rather than reading process.cwd() (this launcher's own directory, which may differ).
  const trustArgs = codexHookTrustArgs(process.env, options.cwd);
  const resumeTarget = sessionId ?? '--last';
  // plan 5588: empty unless CODEX_ACCOUNT picked an account (then the file-store pin).
  const accountArgs = options.codexAccount?.args ?? [];
  // plan 9334: plain HTTPS on a cloud box. A resume is a new process and needs it again.
  const httpsArgs = codexHttpsArgs({
    repoRoot: options.cwd,
    home: codexHomeFor(options.codexAccount),
  });
  // Without --effort the codex config default applies. A resume needs the pin again.
  const effortArgs = options.effort ? ['-c', `model_reasoning_effort="${options.effort}"`] : [];
  const args = resume
    ? [
        'exec',
        ...accountArgs,
        ...httpsArgs,
        ...trustArgs,
        'resume',
        resumeTarget,
        '--json',
        '--model',
        options.model,
        ...effortArgs,
        '-c',
        `sandbox_mode=${JSON.stringify(options.sandbox)}`,
      ]
    : [
        'exec',
        ...accountArgs,
        ...httpsArgs,
        ...trustArgs,
        '--json',
        '--model',
        options.model,
        ...effortArgs,
        '--sandbox',
        options.sandbox,
        '--cd',
        options.cwd,
        '-',
      ];
  return {
    command: resolveCodexBin() ?? 'codex',
    args,
    input: resume ? null : readFileSync(options.promptFile, 'utf8'),
  };
}

function cancellableWait(ms) {
  let timer;
  const promise = new Promise((resolveWait) => {
    timer = setTimeout(resolveWait, ms);
    timer.unref?.();
  });
  return { promise, cancel: () => clearTimeout(timer) };
}

export async function waitAfterForceKill(exited, graceMs = KILL_CONFIRM_MS) {
  const grace = cancellableWait(graceMs);
  const terminated = await Promise.race([exited.then(() => true), grace.promise.then(() => false)]);
  grace.cancel();
  return terminated;
}

export function createIdentityCapture() {
  let carry = Buffer.alloc(0);
  let skipUntilNewline = false;
  let sessionId = null;
  let maxCarryBytesSeen = 0;
  const parseLine = (line) => {
    try {
      const event = JSON.parse(line.toString('utf8'));
      const threadId =
        event?.type === 'thread.started' && typeof event.thread_id === 'string'
          ? event.thread_id.trim()
          : '';
      if (threadId) sessionId = threadId;
    } catch {
      // Stdout remains an untouched byte stream in the log; malformed JSON is not identity.
    }
  };
  return {
    push(chunk) {
      let offset = 0;
      while (offset < chunk.length) {
        const newline = chunk.indexOf(10, offset);
        if (skipUntilNewline) {
          if (newline === -1) return;
          skipUntilNewline = false;
          offset = newline + 1;
          continue;
        }
        const end = newline === -1 ? chunk.length : newline;
        const segment = chunk.subarray(offset, end);
        if (carry.length + segment.length > MAX_IDENTITY_BYTES) {
          carry = Buffer.alloc(0);
          if (newline === -1) {
            skipUntilNewline = true;
            return;
          }
        } else {
          carry = carry.length === 0 ? Buffer.from(segment) : Buffer.concat([carry, segment]);
          maxCarryBytesSeen = Math.max(maxCarryBytesSeen, carry.length);
          if (newline !== -1) {
            parseLine(carry);
            carry = Buffer.alloc(0);
          }
        }
        if (newline === -1) return;
        offset = newline + 1;
      }
    },
    get sessionId() {
      return sessionId;
    },
    get carryBytes() {
      return carry.length;
    },
    get maxCarryBytesSeen() {
      return maxCarryBytesSeen;
    },
  };
}

function detachChild(child, stdoutListener, stderrListener) {
  child.stdout?.removeListener('data', stdoutListener);
  child.stderr?.removeListener('data', stderrListener);
  child.stdout?.unref?.();
  child.stderr?.unref?.();
  child.unref?.();
}

export function writeLog(log, chunk) {
  if (log.writable && !log.destroyed) log.write(chunk);
}

// The child can exit before we finish streaming a large prompt into its stdin. That race is
// EXPECTED and must be logged as such — it is not a fault in this runner. Each platform names
// it differently, and the set below is the whole vocabulary:
//   • POSIX   — `EPIPE`, the classic broken-pipe write.
//   • Windows — `EOF` (message `write EOF`), libuv's UV_EOF on a named pipe whose reader is
//     gone. MEASURED, not assumed (plan 3942): a child calling `process.exit(7)` against a
//     512 KB `end()` yields `{code:'EOF', message:'write EOF'}` on this platform. Its absence
//     here sent every Windows run down the unexpected-error branch and turned
//     `sol-run.test.mjs` into a permanent master red on the scripts battery.
//   • Either  — `ERR_STREAM_*`, Node's own write-after-end / destroyed-stream codes.
// Anything else is a REAL stdin fault and keeps the louder wording.
export function isExpectedStdinRace(error) {
  const code = error?.code;
  if (typeof code !== 'string') return false;
  return code === 'EPIPE' || code === 'EOF' || code.startsWith('ERR_STREAM_');
}

// The writer works on its parent's claim, so it carries the parent's coordination id. Without it
// the worktree owner guard, which Codex runs too since plan 7865, sees the writer's own thread id
// and denies every patch in the parent's worktree (both local writers of 2026-12-12, plan 7857).
// An ambiguous parent identity passes nothing on: guessing an owner is worse than a denied write.
function writerEnv(env) {
  const childEnv = stripApiKeys(env);
  try {
    const owner = coordinationSessionId(env);
    if (owner) childEnv.COORD_SESSION_ID = owner;
  } catch {
    // unresolved: the child keeps its own identity
  }
  return childEnv;
}

async function superviseChild(options, resume, sessionId, log) {
  const invocation = childCommand(options, resume, sessionId);
  if (resume) log.write(`sol-run: resume target ${sessionId ?? '--last'}\n`);
  const child = spawnWithTreeKill(invocation.command, invocation.args, {
    cwd: options.cwd,
    env: writerEnv(options.codexAccount?.env ?? process.env),
    stdio: [invocation.input == null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
  if (invocation.input != null) {
    child.stdin.on('error', (error) => {
      const expectedRace = isExpectedStdinRace(error);
      writeLog(
        log,
        expectedRace
          ? `sol-run: child stdin closed before the prompt finished writing (${error.code})\n`
          : `sol-run: child stdin error while writing the prompt (${error?.code ?? error})\n`,
      );
    });
    child.stdin.end(invocation.input);
  }
  const identity = createIdentityCapture();
  const onStdout = (chunk) => {
    writeLog(log, chunk);
    identity.push(chunk);
  };
  const onStderr = (chunk) => writeLog(log, chunk);
  child.stdout.on('data', onStdout);
  child.stderr.on('data', onStderr);
  const exited = waitForExit(child);
  let settledExit = null;
  exited.then((value) => {
    settledExit = value;
  });
  let logSize = size(options.logFile);
  let rollout = null;
  let rolloutSessionId = null;
  let rolloutSize = rollout?.size ?? 0;
  let lastProgress = options.nowFn();
  for (;;) {
    const poll = cancellableWait(options.pollMs);
    const outcome = await Promise.race([
      exited.then((value) => ({ type: 'exit', value })),
      poll.promise.then(() => ({ type: 'poll' })),
    ]);
    poll.cancel();
    if (outcome.type === 'exit')
      return { ...outcome.value, stalled: false, sessionId: identity.sessionId ?? sessionId };
    const nextLogSize = size(options.logFile);
    let nextRollout = rollout;
    if (rollout) {
      try {
        const stat = statSync(rollout.path);
        nextRollout = { ...rollout, size: stat.size };
      } catch {
        nextRollout = null;
      }
    }
    const effectiveSessionId = identity.sessionId ?? sessionId;
    // Keep a valid binding while the id is unchanged: lookup walks the whole sessions tree.
    if (effectiveSessionId && (effectiveSessionId !== rolloutSessionId || !nextRollout)) {
      nextRollout = rolloutForThread(options.sessionsDir, effectiveSessionId);
      if (nextRollout) rolloutSessionId = effectiveSessionId;
    }
    const nextRolloutSize = nextRollout?.size ?? 0;
    if (
      nextLogSize > logSize ||
      nextRolloutSize > rolloutSize ||
      nextRollout?.path !== rollout?.path
    ) {
      lastProgress = options.nowFn();
    }
    logSize = nextLogSize;
    rollout = nextRollout;
    rolloutSize = nextRolloutSize;
    if (options.nowFn() - lastProgress < options.quietMs) continue;
    if (settledExit)
      return { ...settledExit, stalled: false, sessionId: identity.sessionId ?? sessionId };
    if (!effectiveSessionId) {
      // Deliberately do not fall back to cwd matching: a sibling writer may use
      // the same worktree, so its rollout cannot establish this child's liveness.
      log.write(
        'sol-run: quiet window elapsed without a captured thread id; source-2 rollout liveness was unavailable for this child\n',
      );
    }
    // Captured BEFORE the SIGTERM below, while the tree is still alive — a
    // snapshot taken after the kill would find nothing to walk (plan 3929).
    const treeSnapshot = snapshotDescendants(child.pid);
    options.killFn(child);
    // This grace starts only after a detected stall and SIGTERM. It bounds
    // teardown of an unhealthy process; it is not a deadline on the run.
    const grace = cancellableWait(KILL_GRACE_MS);
    const terminated = await Promise.race([
      exited.then(() => true),
      grace.promise.then(() => false),
    ]);
    grace.cancel();
    // D6 (plan 3929 review round 1): a surviving grandchild is exactly as
    // dangerous whether the DIRECT child died to SIGTERM or needed SIGKILL —
    // a grandchild that ignored the same SIGTERM the direct child obeyed is
    // undetected either way. This used to live only inside `if (!terminated)`
    // below, so the commoner branch (SIGTERM succeeds within the grace
    // period) skipped the whole-tree confirm entirely (findings ff4355 et
    // al.). Both branches below reuse the ONE pre-kill snapshot and the SAME
    // KILL_CONFIRM_MS budget (D5) so the failure log line's claimed timeout
    // is always true of the call that produced it.
    const reportTreeSurvivors = (afterSignal, treeResult) => {
      const survivors = treeResult.survivors ?? [];
      const survivorNote = survivors.length
        ? ` — surviving pid(s): ${survivors.map((s) => `${s.pid} (ppid ${s.ppid})`).join(', ')}`
        : '';
      log.write(
        `sol-run: ERROR: process tree could not be confirmed dead within ${KILL_CONFIRM_MS}ms after ${afterSignal}; refusing to resume to prevent a concurrent writer${survivorNote}\n`,
      );
      detachChild(child, onStdout, onStderr);
      return {
        code: null,
        error: null,
        stalled: false,
        killFailed: true,
        survivors,
        sessionId: identity.sessionId ?? sessionId,
      };
    };
    if (!terminated) {
      options.killFn(child, { signal: 'SIGKILL', force: true });
      // Both must report dead: the direct-child confirm (Node's own
      // 'close'/'error' event, race-free for that one pid) and the whole-tree
      // confirm (proves a grandchild didn't survive the direct kill — the gap
      // this plan closes, finding 80bd63).
      const [directConfirmed, treeResult] = await Promise.all([
        options.confirmFn(exited),
        options.confirmTreeFn(child.pid, treeSnapshot, { timeoutMs: KILL_CONFIRM_MS }),
      ]);
      if (!(directConfirmed && treeResult.dead)) return reportTreeSurvivors('SIGKILL', treeResult);
    } else {
      // The direct child already reported its own death via 'close'/'error'
      // (that is what `terminated` means) — only the whole-tree confirm is
      // still owed here.
      const treeResult = await options.confirmTreeFn(child.pid, treeSnapshot, {
        timeoutMs: KILL_CONFIRM_MS,
      });
      if (!treeResult.dead) return reportTreeSurvivors('SIGTERM', treeResult);
    }
    return {
      code: null,
      error: null,
      stalled: true,
      sessionId: identity.sessionId ?? sessionId,
    };
  }
}

export async function run(options) {
  let log;
  let resumes = 0;
  let exitCode;
  let sessionId = null;
  try {
    if (!options.fakeChild) ensureCodexBootstrap({ trustAnchor: options.cwd });
    log = createWriteStream(options.logFile, { flags: 'a' });
    // plan 5588: one line naming the Codex account this writer bills, in the log and on stderr.
    const accountLine = `sol-run: ${describeCodexAccount(options.codexAccount)}\n`;
    log.write(accountLine);
    process.stderr.write(accountLine);
    for (;;) {
      const outcome = await superviseChild(options, resumes > 0, sessionId, log);
      sessionId = outcome.sessionId ?? sessionId;
      if (outcome.killFailed) {
        exitCode = KILL_FAILED;
        break;
      }
      if (!outcome.stalled) {
        exitCode = outcome.error ? 1 : (outcome.code ?? 1);
        break;
      }
      if (resumes >= options.maxResumes) {
        exitCode = STALLED_OUT;
        break;
      }
      resumes += 1;
      log.write(`\nsol-run: stalled; resuming (${resumes}/${options.maxResumes})\n`);
    }
  } catch (error) {
    exitCode = INTERNAL_ERROR;
    const message = `sol-run: ERROR: ${error?.stack ?? error}\n`;
    if (log) writeLog(log, message);
    process.stderr.write(message);
  } finally {
    if (log) await new Promise((resolveClose) => log.end(resolveClose));
  }
  writeSync(1, `SOL_RUN_EXIT=${exitCode}\n`);
  return exitCode;
}

// The ONE CLI entry (plan 5072 E9): this file's own guard and the root path-compat shim
// scripts/sol-run.mjs both run it. Returns the exit code; never sets it.
export async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    // plan 5588: a bad CODEX_ACCOUNT is not a usage mistake; the wrapper cannot start (exit 5).
    if (error instanceof CodexAccountError) {
      process.stderr.write(`sol-run: ${error.message}\n`);
      writeSync(1, `SOL_RUN_EXIT=${INTERNAL_ERROR}\n`);
      return INTERNAL_ERROR;
    }
    return usage(error.message);
  }
  return run(options);
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) process.exitCode = await main();
