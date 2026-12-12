#!/usr/bin/env node
// scripts/coord/push-tests-runner.mjs — run the name-paired tests of a push ONCE, under ONE wall
// clock, and never fail the caller (plan 5282, design §§ 4.1 and 4.6).
//
//   node scripts/coord/push-tests-runner.mjs --files-from <path> [--wall <seconds>]
//        [--trigger <name>] [--dry-run] [--json <out path>] [--config <coord.config.json path>]
//
// What it does:
//   1. Selects tests with scripts/coord/name-paired-tests.mjs (the only selection rule).
//   2. Runs every configured suite at the same time. `node-test` and `pytest` suites run one child
//      per test file in a pool sized by scripts/coord/pytest-workers.mjs; a vitest suite runs one
//      child whose streamed per-file lines say which files finished.
//   3. One wall: `--wall`, else coord.config.json `pushTests.wallSeconds` (0 = no wall; any env
//      var named in `pushTests.noWallEnv` being set also means no wall). At the wall every child
//      tree is killed and each file without a result is printed "not run, assumed green".
//   4. Prints each red as: the test file, its failing test names, then the two choices.
//   5. Appends one telemetry row per suite to <git common dir>/gate-outcome-telemetry.log in the
//      pre-push hook's row format, so gate-rerun-report.mjs keeps reading it.
//
// The exit code is ALWAYS 0: a red is information for the session that pushed, never a stop.
// This file carries no time budget of its own; the wall is the config number above.
import { execFileSync, spawn } from 'node:child_process';
import { killProcessTreeByPid } from './kill-tree.mjs';
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { GIT_REPO_SELECTOR_VARS, gitRepoIsolatedEnv } from './child-env.mjs';
import { scrubBatteryEnv } from './land/battery-env-scrub.mjs';
import { loadPushTestsConfig, pairedTestsFor, readFileList } from './name-paired-tests.mjs';
import { batteryWorkerCount, pytestWorkerCount, withVitestSlotWorkers } from './pytest-workers.mjs';
import { repoRootFrom } from './scripts-anchor.mjs';

export const PASS = 'pass';
export const FAIL = 'fail';
export const NOT_RUN = 'not-run';

const MAX_WIN_CMD = 6000; // cmd.exe's own line limit is 8191; keep each vitest batch under it
const OUTPUT_TAIL = 40;

// ── pure helpers ────────────────────────────────────────────────────────────────────────────

/** The wall in seconds: CLI value, else 0 when a no-wall env var is `true`, else the config.
 *  `true` exactly, the same predicate as isCloudLand (done-worktree-lib.mjs) and pytest-workers.mjs:
 *  a local shell that exports CLAUDE_CODE_REMOTE=0 / false / 1 keeps its wall. */
export function resolveWall({ cliWall, wallSeconds = 0, noWallEnv = [], env = process.env } = {}) {
  if (cliWall !== undefined && cliWall !== null) return cliWall;
  if (noWallEnv.some((name) => env[name] === 'true')) return 0;
  return wallSeconds;
}

/** Replace the `{files}` argv placeholder with the file list. */
export function expandRun(run, files) {
  const out = [];
  for (const a of run) {
    if (a === '{files}') out.push(...files);
    else out.push(a);
  }
  return out;
}

const ANSI_RX = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
export function stripAnsi(text) {
  return String(text).replace(ANSI_RX, '');
}

/** Failing test names from node:test TAP output (`not ok N - name`, nested included). */
export function parseTapFailures(text) {
  const names = [];
  for (const line of stripAnsi(text).split(/\r?\n/)) {
    const m = /^\s*not ok \d+ - (.*?)(?:\s+#\s.*)?$/.exec(line);
    if (m && !names.includes(m[1])) names.push(m[1]);
  }
  return names;
}

/** Failing test ids from pytest's short summary (`FAILED path::test - why`, `ERROR path`). */
export function parsePytestFailures(text) {
  const names = [];
  for (const line of stripAnsi(text).split(/\r?\n/)) {
    const m = /^(?:FAILED|ERROR) (\S+)/.exec(line.trim());
    if (!m) continue;
    const id = m[1].includes('::') ? m[1].slice(m[1].indexOf('::') + 2) : m[1];
    if (!names.includes(id)) names.push(id);
  }
  return names;
}

/** pytest exit codes: 0 pass, 5 "no tests collected" also pass, anything else is red. */
export function pytestResult(code) {
  return code === 0 || code === 5 ? PASS : FAIL;
}

/**
 * A streaming parser for vitest's default reporter. Lines like
 *   ` ✓ |unit| src/a.test.ts (3 tests) 12ms`, ` ❯ tests/b.test.ts (2 tests | 1 failed) 9ms`,
 *   `   × group > name 3ms`, and the closing `FAIL  tests/b.test.ts > group > name`
 * give a result per finished file. `base` is the suite's cwd (repo-relative), so results are keyed
 * by repo-relative path.
 */
export function createVitestParser(base) {
  const results = new Map();
  let current = null;
  let buffer = '';
  const key = (p) => (base && base !== '.' ? `${base}/${p}` : p);
  function line(raw) {
    const text = stripAnsi(raw).replace(/\s+$/, '');
    const file = /^\s*([✓❯×↓✗])\s+(?:\|[^|]+\|\s+)?(\S+\.(?:test|spec)\.[cm]?[jt]sx?)\b(.*)$/.exec(
      text,
    );
    if (file) {
      const [, mark, path, rest] = file;
      const failed = mark === '❯' || mark === '×' || mark === '✗' || /\d+ failed/.test(rest);
      const k = key(path);
      const prev = results.get(k);
      results.set(k, {
        result: failed || prev?.result === FAIL ? FAIL : PASS,
        failures: prev?.failures ?? [],
      });
      current = failed ? k : null;
      return;
    }
    const test = /^\s+[×✗]\s+(.*?)(?:\s+\d+ms)?$/.exec(text);
    if (test && current) {
      const r = results.get(current);
      if (!r.failures.includes(test[1])) r.failures.push(test[1]);
      return;
    }
    const summary =
      /^\s*FAIL\s+(?:\|[^|]+\|\s+)?(\S+\.(?:test|spec)\.[cm]?[jt]sx?)(?:\s+>\s+(.*))?/.exec(text);
    if (summary) {
      const k = key(summary[1]);
      const r = results.get(k) ?? { result: FAIL, failures: [] };
      r.result = FAIL;
      const name = summary[2]?.replace(/\s+\[.*\]$/, '');
      if (name && !r.failures.includes(name)) r.failures.push(name);
      results.set(k, r);
    }
  }
  return {
    results,
    push(chunk) {
      buffer += chunk;
      let i;
      while ((i = buffer.indexOf('\n')) !== -1) {
        line(buffer.slice(0, i));
        buffer = buffer.slice(i + 1);
      }
    },
    end() {
      if (buffer) line(buffer);
      buffer = '';
    },
  };
}

/** Split a file list into batches whose joined length stays under `limit` characters. */
export function batchFiles(files, limit = MAX_WIN_CMD) {
  const batches = [];
  let cur = [];
  let len = 0;
  for (const f of files) {
    if (cur.length && len + f.length + 1 > limit) {
      batches.push(cur);
      cur = [];
      len = 0;
    }
    cur.push(f);
    len += f.length + 1;
  }
  if (cur.length) batches.push(cur);
  return batches;
}

/**
 * The env a test child sees: this process's, minus git's repo selectors (a hook exports them, and
 * a test that builds a scratch repo would otherwise write into this one) and minus node:test's
 * NODE_TEST_CONTEXT (inherited from an outer `node --test`, it turns `node --test <file>` into a
 * silent child that reports to a parent that is not listening), and minus the names a land or a
 * queue wrapper sets for itself (scripts/coord/land/battery-env-scrub.mjs, plan 4421).
 */
export function testChildEnv(env = process.env, { repoRoot, platform = process.platform } = {}) {
  const out = { ...env };
  const drop = new Set(
    [...GIT_REPO_SELECTOR_VARS, 'NODE_TEST_CONTEXT'].map((n) => n.toUpperCase()),
  );
  for (const k of Object.keys(out)) if (drop.has(k.toUpperCase())) delete out[k];
  if (repoRoot) {
    // Copied coordination scripts run from isolated temporary repositories. Their CommonJS
    // formatter resolver still needs the executing repository's installed dependencies.
    const separator = platform === 'win32' ? ';' : ':';
    const inherited = [];
    for (const key of Object.keys(out)) {
      if (key.toUpperCase() !== 'NODE_PATH') continue;
      inherited.push(...String(out[key]).split(separator).filter(Boolean));
      delete out[key];
    }
    out.NODE_PATH = [...new Set([join(repoRoot, 'node_modules'), ...inherited])].join(separator);
  }
  return scrubBatteryEnv(out);
}

function sanitizeToken(s) {
  return String(s).replace(/[^A-Za-z0-9.,_-]/g, '_');
}

/** One telemetry row in the pre-push hook's gate-outcome format. */
export function telemetryRow({
  ts,
  branch,
  gate,
  result,
  durS,
  sel,
  failed = [],
  sha,
  trigger,
  notRun,
}) {
  let row = `${ts} branch=${sanitizeToken(branch || 'unknown')} gate=${gate} result=${result} dur_s=${durS} sel=${sel}`;
  if (failed.length) row += ` failed=${sanitizeToken(failed.join(','))}`;
  if (sha) row += ` sha=${sha}`;
  row += ` trigger=${sanitizeToken(trigger || 'session')} status=ran`;
  if (notRun) row += ` notrun=${notRun}`;
  return row;
}

export function suiteResult(files) {
  if (files.some((f) => f.result === FAIL)) return FAIL;
  if (files.some((f) => f.result === NOT_RUN)) return NOT_RUN;
  return PASS;
}

// ── process trees ───────────────────────────────────────────────────────────────────────────

function quoteWin(arg) {
  return /[\s"&|<>()^]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg;
}

/** Spawn a child tree that `killTree` can take down whole. */
export function spawnTree(argv, { cwd, env }) {
  const win = process.platform === 'win32';
  let [cmd, ...args] = argv;
  if (cmd === 'node') cmd = process.execPath;
  const useShell = win && cmd !== process.execPath && !/\.exe$/i.test(cmd) && cmd !== 'python';
  if (useShell) {
    return spawn([cmd, ...args].map(quoteWin).join(' '), {
      cwd,
      env,
      shell: true,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }
  return spawn(cmd, args, {
    cwd,
    env,
    windowsHide: true,
    detached: !win,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function killTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  try {
    if (process.platform === 'win32') {
      killProcessTreeByPid(child.pid, { signal: 'SIGKILL' });
    } else {
      process.kill(-child.pid, 'SIGKILL');
    }
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

function collect(child, onChunk) {
  return new Promise((resolveDone) => {
    let out = '';
    const take = (d) => {
      const s = d.toString();
      out += s;
      if (out.length > 4_000_000) out = out.slice(-2_000_000);
      onChunk?.(s);
    };
    child.stdout?.on('data', take);
    child.stderr?.on('data', take);
    child.on('error', (e) => {
      out += `\n${e.message}\n`;
      resolveDone({ code: -1, out });
    });
    child.on('close', (code, signal) => resolveDone({ code: code ?? (signal ? -1 : 0), out }));
  });
}

// ── running a suite ─────────────────────────────────────────────────────────────────────────

function poolWidth(suite) {
  try {
    if (suite.family === 'pytest')
      return pytestWorkerCount(undefined, process.env, { log: () => {} });
    return batteryWorkerCount(undefined, process.env, { log: () => {} });
  } catch {
    return 2;
  }
}

function tail(text, n = OUTPUT_TAIL) {
  return stripAnsi(text).split(/\r?\n/).filter(Boolean).slice(-n);
}

/** For TAP, the lines from the first `not ok` on (that is where the error is); else the tail. */
export function failureExcerpt(text, family, n = OUTPUT_TAIL) {
  if (family !== 'node-test') return tail(text, n);
  const lines = stripAnsi(text).split(/\r?\n/).filter(Boolean);
  const first = lines.findIndex((l) => /^\s*not ok \d+ - /.test(l));
  return first === -1 ? lines.slice(-n) : lines.slice(first, first + n);
}

async function runPerFile(suite, files, ctx) {
  const width = Math.max(1, Math.min(files.length, ctx.width(suite)));
  let next = 0;
  async function worker() {
    while (!ctx.stopped && next < files.length) {
      const entry = files[next++];
      const started = Date.now();
      let child;
      try {
        child = ctx.spawn(expandRun(suite.run, [entry.file]), {
          cwd: resolve(ctx.repoRoot, suite.cwd),
          env: ctx.env,
        });
      } catch (e) {
        Object.assign(entry, {
          result: FAIL,
          failures: [`could not start: ${e.message}`],
          seconds: 0,
        });
        continue;
      }
      ctx.live.add(child);
      const { code, out } = await collect(child);
      ctx.live.delete(child);
      entry.seconds = Math.round((Date.now() - started) / 100) / 10;
      if (ctx.stopped && ctx.killed.has(child)) continue; // the wall took it: stays not-run
      entry.result = suite.family === 'pytest' ? pytestResult(code) : code === 0 ? PASS : FAIL;
      if (entry.result === FAIL) {
        entry.failures =
          suite.family === 'pytest' ? parsePytestFailures(out) : parseTapFailures(out);
        entry.tail = failureExcerpt(out, suite.family);
      }
      ctx.onFile(suite, entry);
    }
  }
  await Promise.all(Array.from({ length: width }, worker));
}

async function runBatch(suite, files, ctx) {
  const cwdAbs = resolve(ctx.repoRoot, suite.cwd);
  const base = suite.cwd === '.' ? '' : suite.cwd;
  const byKey = new Map(files.map((f) => [f.file, f]));
  for (const batch of batchFiles(
    files.map((f) => (base ? relative(base, f.file).replace(/\\/g, '/') : f.file)),
  )) {
    if (ctx.stopped) break;
    const parser = createVitestParser(base);
    const started = Date.now();
    const settled = new Set();
    const settle = () => {
      for (const [k, r] of parser.results) {
        const entry = byKey.get(k);
        if (!entry || settled.has(k)) continue;
        settled.add(k);
        Object.assign(entry, {
          result: r.result,
          failures: r.failures,
          seconds: Math.round((Date.now() - started) / 100) / 10,
        });
        ctx.onFile(suite, entry);
      }
    };
    let child;
    try {
      // plan 5310 S3: the vitest configs no longer import the worker policy; they read
      // VITEST_SLOT_WORKERS, which this launcher computes on the child's final env.
      const env = withVitestSlotWorkers(ctx.env);
      child = ctx.spawn(expandRun(suite.run, batch), { cwd: cwdAbs, env });
    } catch (e) {
      for (const rel of batch) {
        const entry = byKey.get(base ? `${base}/${rel}` : rel);
        if (entry)
          Object.assign(entry, {
            result: FAIL,
            failures: [`could not start: ${e.message}`],
            seconds: 0,
          });
      }
      continue;
    }
    ctx.live.add(child);
    const { code, out } = await collect(child, (s) => {
      parser.push(s);
      settle();
    });
    ctx.live.delete(child);
    parser.end();
    settle();
    if (ctx.stopped && ctx.killed.has(child)) continue;
    for (const rel of batch) {
      const entry = byKey.get(base ? `${base}/${rel}` : rel);
      if (!entry || entry.result !== NOT_RUN) continue;
      entry.result = code === 0 ? PASS : FAIL;
      entry.seconds = Math.round((Date.now() - started) / 100) / 10;
      if (entry.result === FAIL) {
        entry.failures = [`no per-file result; the run exited ${code}`];
        entry.tail = tail(out);
      }
      ctx.onFile(suite, entry);
    }
  }
}

// ── git facts for telemetry ─────────────────────────────────────────────────────────────────

function gitOut(repoRoot, args) {
  try {
    return execFileSync('git', args, {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: gitRepoIsolatedEnv(),
    }).trim();
  } catch {
    return '';
  }
}

function telemetryLogPath(repoRoot) {
  const common = gitOut(repoRoot, ['rev-parse', '--git-common-dir']);
  if (!common) return null;
  return join(
    isAbsolute(common) ? common : resolve(repoRoot, common),
    'gate-outcome-telemetry.log',
  );
}

const LOG_HEADER = `# gate-outcome-telemetry.log — one line per gate run, NEVER committed (lives inside .git/):
#   <ISO-8601 UTC> branch=<b> gate=<name> result=pass|fail|not-run|... dur_s=<n> sel=<n-files> [failed=<f1,f2>] [sha=<head12>] trigger=<origin> status=ran [notrun=<n>]
`;

// ── the run ─────────────────────────────────────────────────────────────────────────────────

/**
 * Select, run, print, record. Never throws for a test outcome; returns the JSON report.
 * Injectable: `spawnFn` (spawnTree-shaped), `width` (pool width per suite), `log`, `env`.
 */
export async function runPushTests({
  files,
  repoRoot,
  config,
  wallSeconds,
  trigger = 'session',
  dryRun = false,
  jsonPath,
  log = console.log,
  spawnFn = spawnTree,
  killFn = killTree,
  width = poolWidth,
  env = process.env,
  telemetry = true,
} = {}) {
  // A deploy run (design § 4.4) prints the same results under its own label; what a red means
  // there is the deploy command's call, not the two choices a push author gets.
  const deploy = trigger === 'deploy';
  // A tested deploy keeps the name-pair selection alone: the folder-scanning tests run at push
  // only, so a deploy gains no new stop on a test result (plan 6217 S2).
  const selection = pairedTestsFor(files, {
    suites: config.suites,
    repoRoot,
    folderTests: !deploy,
  });
  const P = deploy ? 'deploy tests' : 'push tests';
  const report = { wallSeconds, wallHit: false, dryRun, suites: [], reds: [] };
  for (const suite of config.suites) {
    report.suites.push({
      name: suite.name,
      files: (selection[suite.name] ?? []).map((file) => ({
        file,
        result: NOT_RUN,
        seconds: 0,
        failures: [],
      })),
    });
  }
  const total = report.suites.reduce((n, s) => n + s.files.length, 0);
  const wallText = wallSeconds > 0 ? `${wallSeconds}s wall` : 'no wall';
  log(`${P}: ${total} name-paired test file(s), ${wallText}, trigger=${trigger}`);
  for (const s of report.suites) {
    if (s.files.length) log(`${P}:   ${s.name}: ${s.files.length} file(s)`);
  }
  if (dryRun) {
    for (const s of report.suites) for (const f of s.files) log(`${P}:   [${s.name}] ${f.file}`);
    if (jsonPath) writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`);
    return report;
  }
  if (!total) {
    log(`${P}: nothing to run (no changed file has a name-paired test)`);
    if (jsonPath) writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`);
    return report;
  }

  const ctx = {
    repoRoot,
    env: testChildEnv(env, { repoRoot }),
    stopped: false,
    live: new Set(),
    killed: new Set(),
    width,
    spawn: spawnFn,
    onFile(suite, entry) {
      const mark = entry.result === PASS ? 'pass' : entry.result === FAIL ? 'RED ' : entry.result;
      log(`${P}: ${mark} ${entry.file} (${entry.seconds}s)`);
    },
  };
  const started = Date.now();
  const suiteStarted = new Map();
  let timer = null;
  if (wallSeconds > 0) {
    timer = setTimeout(() => {
      report.wallHit = true;
      ctx.stopped = true;
      log(`${P}: the ${wallSeconds}s wall is up — stopping every suite`);
      for (const child of ctx.live) {
        ctx.killed.add(child);
        killFn(child);
      }
    }, wallSeconds * 1000);
  }
  const suiteDur = new Map();
  await Promise.all(
    config.suites.map(async (suite) => {
      const entry = report.suites.find((s) => s.name === suite.name);
      if (!entry.files.length) return;
      suiteStarted.set(suite.name, Date.now());
      try {
        if (suite.family === 'node-test' || suite.family === 'pytest')
          await runPerFile(suite, entry.files, ctx);
        else await runBatch(suite, entry.files, ctx);
      } catch (e) {
        for (const f of entry.files) {
          if (f.result === NOT_RUN && !ctx.stopped) {
            f.result = FAIL;
            f.failures = [`runner error: ${e.message}`];
          }
        }
      }
      suiteDur.set(suite.name, Math.round((Date.now() - suiteStarted.get(suite.name)) / 1000));
    }),
  );
  if (timer) clearTimeout(timer);

  // ── report ──
  const notRun = [];
  for (const s of report.suites) {
    for (const f of s.files) {
      if (f.result === FAIL) report.reds.push({ suite: s.name, file: f.file, tests: f.failures });
      if (f.result === NOT_RUN) notRun.push(f.file);
    }
  }
  for (const red of report.reds) {
    const entry = report.suites
      .find((s) => s.name === red.suite)
      .files.find((f) => f.file === red.file);
    log('');
    log(`${P}: RED ${red.file} (${red.suite})`);
    for (const t of red.tests.length
      ? red.tests
      : ['(no test name parsed; see the output below)']) {
      log(`${P}:   failing: ${t}`);
    }
    for (const l of entry.tail ?? []) log(`${P}:   | ${l}`);
    const stem = basename(red.file)
      .replace(/\.[^.]+$/, '')
      .replace(/[^A-Za-z0-9]+/g, '-')
      .toLowerCase();
    if (deploy) {
      log(`${P}:   the deploy command decides whether this red stops the deploy`);
    } else {
      log(
        `${P}:   fix now: fix it in this branch, then re-run: ${expandRun(config.suites.find((s) => s.name === red.suite).run, [red.file]).join(' ')}`,
      );
      log(
        `${P}:   file a plan: node scripts/next-plan-id.mjs claim --category Coord --slug fix-red-${stem} --body <plan body path>`,
      );
    }
  }
  if (notRun.length) {
    log('');
    log(`${P}: ${notRun.length} file(s) not run, assumed green (the wall stopped them):`);
    for (const f of notRun) log(`${P}:   not run, assumed green: ${f}`);
  }
  const reds = report.reds.length;
  log(
    `${P}: done in ${Math.round((Date.now() - started) / 1000)}s — ${reds} red, ${notRun.length} not run, ${total - reds - notRun.length} green. ${deploy ? 'The deploy command decides what a red means.' : 'A red never blocks this push.'}`,
  );

  if (telemetry) {
    try {
      const logPath = telemetryLogPath(repoRoot);
      if (logPath) {
        const branch = gitOut(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']) || 'unknown';
        const sha = /^[0-9a-f]{7,}$/.test(gitOut(repoRoot, ['rev-parse', '--short=12', 'HEAD']))
          ? gitOut(repoRoot, ['rev-parse', '--short=12', 'HEAD'])
          : '';
        const ts = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
        const rows = [];
        for (const s of report.suites) {
          if (!s.files.length) continue;
          rows.push(
            telemetryRow({
              ts,
              branch,
              gate: s.name,
              result: suiteResult(s.files),
              durS: suiteDur.get(s.name) ?? 0,
              sel: s.files.length,
              failed: s.files.filter((f) => f.result === FAIL).map((f) => basename(f.file)),
              sha,
              trigger,
              notRun: s.files.filter((f) => f.result === NOT_RUN).length,
            }),
          );
        }
        const header = existsSync(logPath) ? '' : LOG_HEADER;
        appendFileSync(logPath, header + rows.map((r) => `${r}\n`).join(''));
      }
    } catch {
      /* telemetry never surfaces */
    }
  }
  if (jsonPath) {
    const clean = {
      ...report,
      suites: report.suites.map((s) => ({
        name: s.name,
        files: s.files.map(({ tail: _t, ...f }) => f),
      })),
    };
    writeFileSync(jsonPath, `${JSON.stringify(clean, null, 2)}\n`);
  }
  return report;
}

// ── CLI ───────────────────────────────────────────────────────────────────────────────────

export function parseArgs(argv) {
  const opts = { trigger: 'session', dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--files-from') opts.filesFrom = argv[++i];
    else if (a === '--wall') opts.wall = argv[++i];
    else if (a === '--trigger') opts.trigger = argv[++i];
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--json') opts.json = argv[++i];
    else if (a === '--config') opts.config = argv[++i];
    else throw new Error(`unknown argument ${a}`);
  }
  if (opts.wall !== undefined) {
    if (!/^\d+$/.test(String(opts.wall))) throw new Error('--wall takes a whole number of seconds');
    opts.wall = Number(opts.wall);
  }
  return opts;
}

export async function main(argv = process.argv.slice(2)) {
  try {
    const opts = parseArgs(argv);
    const repoRoot = repoRootFrom(dirname(fileURLToPath(import.meta.url)));
    const config = loadPushTestsConfig(
      repoRoot,
      opts.config ? resolve(opts.config) : join(repoRoot, 'coord.config.json'),
    );
    const files = opts.filesFrom ? readFileList(opts.filesFrom) : [];
    const wallSeconds = resolveWall({
      cliWall: opts.wall,
      wallSeconds: config.wallSeconds,
      noWallEnv: config.noWallEnv,
    });
    if (opts.json) mkdirSync(dirname(resolve(opts.json)), { recursive: true });
    await runPushTests({
      files,
      repoRoot,
      config,
      wallSeconds,
      trigger: opts.trigger,
      dryRun: opts.dryRun,
      jsonPath: opts.json,
    });
  } catch (e) {
    console.log(
      `push-tests-runner: the runner itself failed (${e?.message ?? e}) — no test verdict this run; the caller is not stopped by it.`,
    );
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    () => process.exit(0),
    () => process.exit(0),
  );
}
