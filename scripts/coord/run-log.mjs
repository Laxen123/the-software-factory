#!/usr/bin/env node
// scripts/coord/run-log.mjs (plan 6520): the run log. A scheduled run writes its summary here
// instead of mailing it; any session reads it back with one fetch and no mailbox.
//
//   node scripts/coord/run-log.mjs write --routine <name> --subject "<text>" --file <path>
//        [--plan <id>] [--outcome <word>] [--results <path>]
//   node scripts/coord/run-log.mjs list [--since <YYYY-MM-DD>] [--routine <name>]
//   node scripts/coord/run-log.mjs read <path or session id>
//
// Store: one coordination ref, `refs/heads/coord/run-logs`, one JSON file per run at
// `logs/<UTC date>/<UTC time>Z-<routine>-<session id or nosession>-<uuid>.json`, appended through
// coordWrite (a child of the tip, pushed without force). A cloud box cannot delete a ref, so
// there is one ref, not one per run. Nothing is pruned; the reader lists by day folder, so its
// cost does not grow with age.
//
// `write` can never stop a run: errors are caught and reported, exit 0.
// `list` and `read` may fail loudly (exit 1) on a failed fetch.
//
// Push and land steps never call this module. Callers use the result to report whether the log
// was written. It works on any branch by finding the repo with `git rev-parse --show-toplevel`.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { gitRepoIsolatedEnv } from './child-env.mjs';
import { coordRef } from './coord-refs.mjs';
import { coordWrite } from './coord-git.mjs';
import { coordinationSessionId } from './coord-session-id.mjs';

export const RUN_LOGS_BRANCH = 'coord/run-logs';
export const RUN_LOGS_REF = coordRef('run-logs');
const TRACKING_REF = `refs/remotes/origin/${RUN_LOGS_BRANCH}`;
const FETCH_SPEC = `+${RUN_LOGS_REF}:${TRACKING_REF}`;
export const RUN_LOG_SCHEMA_VERSION = 1;
// The default `list` window: the two days the mail-reading step looked back before this log
// existed (plan 6520 S3).
const DEFAULT_WINDOW_DAYS = 2;
const DAY_MS = 86_400_000;

const oneLine = (s) =>
  String(s ?? '')
    .replace(/\s+/g, ' ')
    .trim();
const safeName = (s) =>
  String(s ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);

function parseArgs(argv) {
  const opts = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) opts[a.slice(2, eq)] = a.slice(eq + 1);
      else {
        const next = argv[i + 1];
        opts[a.slice(2)] = next !== undefined && !next.startsWith('--') ? argv[++i] : '';
      }
    } else rest.push(a);
  }
  return { opts, rest };
}

function runGit(dir, args) {
  return execFileSync('git', args, {
    cwd: dir,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: gitRepoIsolatedEnv({ GIT_TERMINAL_PROMPT: '0', HUSKY: '0' }),
  });
}

const repoRoot = (cwd) => runGit(cwd, ['rev-parse', '--show-toplevel']).trim();

/** Build the ONE record and ONE path for a write; computed once so a retry writes the same file. */
export function buildRunLog(
  { routine, subject, summary, planId, outcome, results },
  env = process.env,
  now = new Date(),
) {
  const name = safeName(routine);
  if (!name) throw new Error('--routine is required');
  if (!oneLine(subject)) throw new Error('--subject is required');
  const iso = now.toISOString();
  let sessionId = oneLine(env.CLAUDE_CODE_REMOTE_SESSION_ID);
  if (!sessionId) {
    try {
      sessionId = oneLine(coordinationSessionId(env));
    } catch {
      sessionId = '';
    }
  }
  const idPart = safeName(sessionId) || 'nosession';
  const date = iso.slice(0, 10);
  const time = iso.slice(11, 19).replace(/:/g, '');
  // The trailing UUID is drawn once here, so a same-second write never reuses a path.
  const path = `logs/${date}/${time}Z-${name}-${idPart}-${randomUUID()}.json`;
  const record = {
    schemaVersion: RUN_LOG_SCHEMA_VERSION,
    routine: name,
    subject: oneLine(subject),
    summary,
    ...(results !== undefined ? { results } : {}),
    ...(planId ? { planId: oneLine(planId) } : {}),
    ...(outcome ? { outcome: oneLine(outcome) } : {}),
    accountUuid: oneLine(env.CLAUDE_CODE_ACCOUNT_UUID) || null,
    sessionId: sessionId || null,
    writtenAt: iso,
  };
  return { path, record };
}

/** Write one log. Never throws: returns { ok, path } or { ok: false, reason }. */
export function writeRunLog(
  opts,
  { cwd = process.cwd(), env = process.env, now, out = console.log } = {},
) {
  try {
    if (!opts.file) throw new Error('--file is required');
    const summary = readFileSync(opts.file, 'utf8');
    let results;
    if (opts.results !== undefined) {
      try {
        if (!opts.results) throw new Error('--results needs a file');
        results = JSON.parse(readFileSync(opts.results, 'utf8'));
      } catch (e) {
        out(`RUN-LOG: results dropped (${oneLine(e.message)})`);
      }
    }
    const { path, record } = buildRunLog(
      {
        routine: opts.routine,
        subject: opts.subject,
        summary,
        results,
        planId: opts.plan,
        outcome: opts.outcome,
      },
      env,
      now,
    );
    const content = `${JSON.stringify(record, null, 2)}\n`;
    coordWrite(repoRoot(cwd), {
      ref: RUN_LOGS_BRANCH,
      preserveFormatting: true,
      message: `chore(run-log): ${record.routine} ${record.writtenAt.slice(0, 10)}`,
      tool: 'run-log',
      mutate: () => ({ [path]: content }),
    });
    return { ok: true, path };
  } catch (e) {
    const reason = oneLine(e?.stderr || e?.message || e);
    return { ok: false, reason: (reason || 'unknown error').slice(0, 300) };
  }
}

/** Fetch the log ref. Returns the commit sha, or null when origin has no such ref. Throws on a failed fetch. */
function fetchTip(dir) {
  const remote = runGit(dir, ['ls-remote', 'origin', RUN_LOGS_REF]).trim();
  if (!remote) return null;
  runGit(dir, ['fetch', '--no-tags', 'origin', FETCH_SPEC]);
  return runGit(dir, ['rev-parse', '--verify', TRACKING_REF]).trim();
}

const lines = (s) => s.split('\n').filter(Boolean);

function windowStart(since, now) {
  if (since) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(since)) throw new Error('--since must be YYYY-MM-DD');
    return since;
  }
  return new Date(now.getTime() - (DEFAULT_WINDOW_DAYS - 1) * DAY_MS).toISOString().slice(0, 10);
}

function readRecord(dir, sha, path) {
  try {
    const rec = JSON.parse(runGit(dir, ['show', `${sha}:${path}`]));
    if (!rec || typeof rec !== 'object' || typeof rec.subject !== 'string') return null;
    return rec;
  } catch {
    return null;
  }
}

/** The log entries in the window, oldest first. An unparseable file is an `unreadable` entry. */
export function listRunLogs(dir, { since, routine, now = new Date() } = {}) {
  const sha = fetchTip(dir);
  if (!sha) return null;
  const from = windowStart(since, now);
  const days = lines(runGit(dir, ['ls-tree', '--name-only', sha, 'logs/']))
    .map((p) => p.replace(/^logs\//, '').replace(/\/$/, ''))
    .filter((d) => d >= from)
    .sort();
  const want = routine ? safeName(routine) : null;
  const entries = [];
  for (const day of days) {
    const paths = lines(runGit(dir, ['ls-tree', '-r', '--name-only', sha, `logs/${day}/`])).sort();
    for (const path of paths) {
      if (want && !path.split('/').pop().includes(`Z-${want}-`)) continue;
      const rec = readRecord(dir, sha, path);
      if (!rec) {
        entries.push({ path, unreadable: true });
        continue;
      }
      if (want && rec.routine !== want) continue;
      entries.push({ path, record: rec });
    }
  }
  return entries;
}

function findRunLog(dir, key) {
  const sha = fetchTip(dir);
  if (!sha) return null;
  const all = lines(runGit(dir, ['ls-tree', '-r', '--name-only', sha, 'logs/'])).sort();
  if (all.includes(key)) return { path: key, record: readRecord(dir, sha, key) };
  // The record's own sessionId decides, never the filename: an exact id wins; a sanitised-only
  // match is a fallback and ambiguous when it spans several distinct ids.
  const want = safeName(key);
  const cands = all
    .filter((p) => want && p.includes(want))
    .map((path) => ({ path, record: readRecord(dir, sha, path) }))
    .filter(({ record: r }) => r && safeName(r.sessionId) === want);
  const exact = cands.filter(({ record: r }) => r.sessionId === key);
  const pool = exact.length ? exact : cands;
  if (!exact.length && new Set(pool.map(({ record: r }) => r.sessionId)).size > 1) {
    return { ambiguous: pool.map((c) => c.path) };
  }
  // Order within one millisecond is not recorded: equal writtenAt ties break by path, larger wins.
  pool.sort(
    (x, y) => x.record.writtenAt.localeCompare(y.record.writtenAt) || x.path.localeCompare(y.path),
  );
  return pool.pop() ?? { path: null };
}

const NO_LOGS = 'RUN-LOG: no run logs yet';

export function main(argv, { cwd = process.cwd(), env = process.env, out = console.log } = {}) {
  const [verb, ...tail] = argv;
  const { opts, rest } = parseArgs(tail);
  if (verb === 'write') {
    const res = writeRunLog(opts, { cwd, env, out });
    out(res.ok ? `RUN-LOG: written ${res.path}` : `RUN-LOG: not written (${res.reason})`);
    return 0;
  }
  try {
    const dir = repoRoot(cwd);
    if (verb === 'list') {
      const entries = listRunLogs(dir, { since: opts.since, routine: opts.routine });
      if (!entries || !entries.length) {
        out(NO_LOGS);
        return 0;
      }
      for (const e of entries) {
        if (e.unreadable) {
          out(`unreadable\t${e.path}`);
          continue;
        }
        const r = e.record;
        out([r.writtenAt, r.routine, r.subject, r.sessionId ?? '-', e.path].join('\t'));
      }
      return 0;
    }
    if (verb === 'read') {
      if (!rest[0]) throw new Error('read needs a path or a session id');
      const hit = findRunLog(dir, rest[0]);
      if (!hit) {
        out(NO_LOGS);
        return 0;
      }
      if (hit.ambiguous) {
        out(`RUN-LOG: ${rest[0]} is ambiguous, pass one path: ${hit.ambiguous.join(' ')}`);
        return 1;
      }
      if (!hit.path) {
        out(`RUN-LOG: no log matches ${rest[0]}`);
        return 1;
      }
      if (!hit.record) {
        out(`RUN-LOG: ${hit.path} is unreadable`);
        return 1;
      }
      const r = hit.record;
      out(
        `# ${r.subject}\nroutine: ${r.routine}  written: ${r.writtenAt}  session: ${r.sessionId ?? '-'}\n`,
      );
      out(r.summary);
      if (Object.hasOwn(r, 'results')) out(`results:\n${JSON.stringify(r.results, null, 2)}`);
      return 0;
    }
    console.error('usage: run-log.mjs write|list|read (see the header of this file)');
    return 2;
  } catch (e) {
    console.error(`RUN-LOG: ${oneLine(e?.stderr || e?.message || e)}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
