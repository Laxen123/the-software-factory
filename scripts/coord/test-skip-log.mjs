// plan 4669 S1: committed skip-log of tests a land skipped (flaky / master-red), so the daily
// full-suite run owns them. Reads are plain file reads; writes go through coordWrite (plan 5400).
import { readFileSync as fsReadFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { coordWrite as realCoordWrite } from './coord-git.mjs';
import { gitRepoIsolatedEnv } from './child-env.mjs';

export const SKIP_LOG_REL = 'scripts/coord/test-skip-log.json';
export const SKIP_SUITES = Object.freeze([
  'pytest',
  'battery',
  'vitest-backend',
  'vitest-frontend',
  'vitest-shared',
  'node-test-shared',
]);
export const SKIP_KINDS = Object.freeze(['flaky', 'master-red']);

export function skipLogPath(repoRoot) {
  return join(repoRoot, SKIP_LOG_REL);
}

const normTest = (t) => String(t).replace(/\\/g, '/');

function validateEntry(e, where) {
  if (!e || typeof e !== 'object' || Array.isArray(e))
    throw new Error(`${where}: entry is not an object`);
  if (typeof e.test !== 'string' || !e.test) throw new Error(`${where}: entry missing test`);
  if (typeof e.suite !== 'string' || !e.suite) throw new Error(`${where}: entry missing suite`);
  if (!SKIP_SUITES.includes(e.suite)) throw new Error(`${where}: unknown suite "${e.suite}"`);
  if (e.kind !== undefined && !SKIP_KINDS.includes(e.kind))
    throw new Error(`${where}: unknown kind "${e.kind}"`);
  if (
    e.kind === 'master-red' &&
    !(
      (typeof e.plan === 'string' && /^[1-9]\d*$/.test(e.plan)) ||
      (typeof e.plan === 'number' && Number.isSafeInteger(e.plan) && e.plan > 0)
    )
  )
    throw new Error(`${where}: master-red entry requires plan (a plan id)`);
}

export function parseSkipLog(text, path) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new Error(`${path}: malformed skip-log JSON (${e.message})`);
  }
  if (!Array.isArray(data)) throw new Error(`${path}: skip-log must be a JSON array`);
  for (const e of data) validateEntry(e, path);
  return data.map((e) => ({ ...e, test: normTest(e.test) }));
}

export function readSkipLog(repoRoot, { readFileSync = fsReadFileSync } = {}) {
  const path = skipLogPath(repoRoot);
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return []; // checkout predating plan 4669
    throw e;
  }
  return parseSkipLog(text, path);
}

export const skipKey = (entry) => `${entry.suite}:${entry.test}`;

export function isSkipped(log, suite, test) {
  const t = normTest(test);
  return log.some((e) => e.suite === suite && normTest(e.test) === t);
}

export function skippedTests(log, suite) {
  return log.filter((e) => e.suite === suite).map((e) => e.test);
}

export function mergeSkipEntries(log, entries, { now = new Date().toISOString() } = {}) {
  const map = new Map(log.map((e) => [skipKey(e), e]));
  for (const raw of entries) {
    validateEntry(raw, 'mergeSkipEntries');
    if (!SKIP_KINDS.includes(raw.kind))
      throw new Error(`mergeSkipEntries: unknown kind "${raw.kind}"`);
    const entry = { ...raw, test: normTest(raw.test) };
    const key = skipKey(entry);
    const prev = map.get(key);
    if (prev) {
      map.set(key, { ...entry, firstSeen: prev.firstSeen, lastSeen: entry.lastSeen || now });
    } else {
      const seen = entry.firstSeen || now;
      map.set(key, { ...entry, firstSeen: seen, lastSeen: seen });
    }
  }
  return [...map.values()].sort((a, b) =>
    a.suite !== b.suite
      ? a.suite < b.suite
        ? -1
        : 1
      : a.test < b.test
        ? -1
        : a.test > b.test
          ? 1
          : 0,
  );
}

export function serializeSkipLog(log) {
  return JSON.stringify(log, null, 2) + '\n';
}

const plural = (n) => (n === 1 ? 'entry' : 'entries');

// The skip-log text as it stands on a tip (null = absent = empty), parsed like readSkipLog.
const readSkipLogFrom = (reader) => {
  const text = reader.read(SKIP_LOG_REL);
  return text === null ? [] : parseSkipLog(text, SKIP_LOG_REL);
};

export function appendSkipEntries(
  repoRoot,
  entries,
  { coordWrite = realCoordWrite, message, now } = {},
) {
  if (!entries || entries.length === 0) return { noop: true };
  const plan = entries.find((e) => e.plan)?.plan || 'land';
  // mutate reads the log from the tip it lands on: coordWrite re-runs it on every lease rejection.
  const mutate = (reader) => ({
    [SKIP_LOG_REL]: serializeSkipLog(mergeSkipEntries(readSkipLogFrom(reader), entries, { now })),
  });
  return coordWrite(repoRoot, {
    relPaths: [SKIP_LOG_REL],
    mutate,
    message:
      message || `chore(test-skip-log): log ${entries.length} ${plural(entries.length)} (${plan})`,
    tool: 'test-skip-log',
  });
}

export function pruneSkipEntries(repoRoot, keys, { coordWrite = realCoordWrite, message } = {}) {
  if (!keys || keys.length === 0) return { noop: true };
  const drop = new Set(keys.map(normTest));
  const mutate = (reader) => ({
    [SKIP_LOG_REL]: serializeSkipLog(readSkipLogFrom(reader).filter((e) => !drop.has(skipKey(e)))),
  });
  return coordWrite(repoRoot, {
    relPaths: [SKIP_LOG_REL],
    mutate,
    message: message || `chore(test-skip-log): prune ${keys.length} green ${plural(keys.length)}`,
    tool: 'test-skip-log',
  });
}

function main(argv) {
  let repo;
  let suite;
  let jsonFile;
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--repo' && argv[i + 1]) repo = argv[++i];
    else if (argv[i] === '--suite' && argv[i + 1]) suite = argv[++i];
    else if (argv[i] === '--json' && argv[i + 1]) jsonFile = argv[++i];
    else rest.push(argv[i]);
  }
  const [cmd, ...operands] = rest;
  const usage = () => {
    console.error(
      'usage: test-skip-log.mjs append --json <file> | prune <suite:test>... | list [--suite <s>] [--repo <path>]',
    );
    process.exitCode = 2;
  };
  if (!['append', 'prune', 'list'].includes(cmd)) return usage();
  if (cmd === 'append' && (!jsonFile || operands.length)) return usage();
  if (cmd === 'prune' && !operands.length) return usage();
  if (cmd === 'list' && operands.length) return usage();
  try {
    const root =
      repo ||
      execFileSync('git', ['rev-parse', '--show-toplevel'], {
        encoding: 'utf8',
        env: gitRepoIsolatedEnv(),
      }).trim();
    if (cmd === 'list') {
      const log = readSkipLog(root);
      console.log(JSON.stringify(suite ? log.filter((e) => e.suite === suite) : log, null, 2));
    } else if (cmd === 'append') {
      const entries = JSON.parse(fsReadFileSync(jsonFile, 'utf8'));
      if (!Array.isArray(entries)) throw new Error(`${jsonFile}: expected a JSON array`);
      console.log(JSON.stringify(appendSkipEntries(root, entries)));
    } else {
      console.log(JSON.stringify(pruneSkipEntries(root, operands)));
    }
  } catch (error) {
    console.error(`test-skip-log: ${error.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
