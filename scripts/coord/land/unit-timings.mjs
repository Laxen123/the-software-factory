import { execFileSync } from 'node:child_process';
import { cpus as osCpus } from 'node:os';
import { isAbsolute, relative } from 'node:path';
// Plan 5094: shared duration history, outside master; non-force parented CAS.
import { coordRef } from '../coord-refs.mjs';
import {
  git as coordGit,
  gitWithLockRetry,
  lsRemoteTimed,
  errText,
  sleepSync,
} from '../coord-git.mjs';
import { classifyPushResult } from '../claim-plan-lib.mjs';
export const TIMINGS_REF = coordRef('land-timings');
export const TIMINGS_REF_LOCAL = `refs/remotes/origin/${TIMINGS_REF.slice('refs/heads/'.length)}`;
export const TIMINGS_DOC_NAME = 'unit-timings.json';
const QUIET = { stdio: ['ignore', 'pipe', 'pipe'] };
function validateReading(r) {
  if (
    !r ||
    !Number.isFinite(r.seconds) ||
    r.seconds < 0 ||
    !Number.isFinite(Date.parse(r.iso)) ||
    !r.box ||
    typeof r.box !== 'object'
  )
    throw new Error('invalid timing reading');
}
function validateDoc(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc))
    throw new Error('invalid timings document');
  for (const rows of Object.values(doc)) {
    if (!Array.isArray(rows)) throw new Error('invalid timings rows');
    rows.forEach(validateReading);
  }
  return doc;
}
function readView(cwd, { gitImpl = coordGit, fetch = true } = {}) {
  if (fetch) {
    try {
      gitWithLockRetry(
        cwd,
        ['fetch', '--quiet', 'origin', `+${TIMINGS_REF}:${TIMINGS_REF_LOCAL}`],
        { _git: gitImpl, ...QUIET },
      );
    } catch (error) {
      // Only a successful remote absence probe may start a parentless first commit.
      if (!lsRemoteTimed(cwd, TIMINGS_REF, { _git: gitImpl }).trim())
        return { sha: null, readings: {} };
      throw error;
    }
  }
  const sha = gitImpl(
    cwd,
    ['for-each-ref', '--format=%(objectname)', TIMINGS_REF_LOCAL],
    QUIET,
  ).trim();
  if (!sha) return { sha: null, readings: {} };
  return {
    sha,
    readings: validateDoc(JSON.parse(gitImpl(cwd, ['show', `${sha}:${TIMINGS_DOC_NAME}`], QUIET))),
  };
}
/** Returns unit-id -> last five readings, including older content blobs. Read faults throw. */
export function readTimings(cwd, options = {}) {
  return readView(cwd, options).readings;
}
/** rows: [{ unit, seconds, iso, box: { remote, cpus, env }, blob }]. Never throws. */
export function recordReadings(
  cwd,
  rows,
  { gitImpl = coordGit, attempts = 12, sleep = () => sleepSync(200) } = {},
) {
  try {
    if (!Array.isArray(rows)) throw new Error('readings must be an array');
    rows.forEach((r) => {
      validateReading(r);
      if (!r.unit || typeof r.unit !== 'string') throw new Error('reading needs unit');
    });
    if (!rows.length) return { ok: true, unchanged: true };
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const { sha, readings } = readView(cwd, { gitImpl });
      for (const { unit, ...reading } of rows) {
        const prior = Object.hasOwn(readings, unit) ? readings[unit] : [];
        Object.defineProperty(readings, unit, {
          value: [...prior, reading].sort((a, b) => a.iso.localeCompare(b.iso)).slice(-5),
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
      const blob = gitImpl(cwd, ['hash-object', '-w', '--stdin'], {
        input: JSON.stringify(readings) + '\n',
      }).trim();
      const tree = gitImpl(cwd, ['mktree'], {
        input: `100644 blob ${blob}\t${TIMINGS_DOC_NAME}\n`,
      }).trim();
      const args = ['commit-tree', tree];
      if (sha) args.push('-p', sha);
      args.push('-m', `coord(land-timings): record durations\n\nTiming-Attempt: ${attempt}`);
      const commit = gitImpl(cwd, args).trim();
      try {
        gitWithLockRetry(cwd, ['push', '--quiet', 'origin', `${commit}:${TIMINGS_REF}`], {
          _git: gitImpl,
          env: { HUSKY: '0' },
          ...QUIET,
        });
      } catch (error) {
        if (!classifyPushResult({ ok: false, stderr: errText(error) }).lost) throw error;
        if (attempt < attempts) {
          sleep();
          continue;
        }
        throw new Error(`timings CAS contended after ${attempts} attempts`);
      }
      try {
        gitImpl(cwd, ['update-ref', TIMINGS_REF_LOCAL, commit, sha || '0'.repeat(40)], QUIET);
      } catch {
        try {
          readView(cwd, { gitImpl });
        } catch {
          /* remote write succeeded */
        }
      }
      return { ok: true, sha: commit, attempts: attempt };
    }
    throw new Error('timings CAS requires at least one attempt');
  } catch (error) {
    return {
      ok: false,
      warning: `land-timings: ${String(error.message ?? error).replace(/[\r\n]+/g, ' ')}`,
    };
  }
}

// Shared identity for history readers and writers.
export function timingEnvClass(env = process.env, cpus = osCpus) {
  return env.CLOUD_ENV || `${cpus().length}cpu`;
}
export function timingFileId(cwd, file) {
  return (isAbsolute(file) ? relative(cwd, file) : file).replace(/\\/g, '/');
}

// Bound each query independently; a failed query leaves only its own paths unknown.
export const BLOB_ARGV_MAX_CHARS = 24000;
export function resolveFileBlobs(cwd, paths, exec = execFileSync) {
  const blobs = new Map();
  const prefix = ['ls-tree', '-z', 'HEAD', '--'];
  let chunk = [];
  let size = prefix.join(' ').length + 1;
  const query = () => {
    if (!chunk.length) return;
    try {
      const tree = exec('git', [...prefix, ...chunk], {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 5000,
      });
      for (const entry of tree.split('\0')) {
        const match = /^\d+ blob (\S+)\t([\s\S]+)$/.exec(entry);
        if (match) blobs.set(match[2], match[1]);
      }
    } catch {
      /* Missing content has no identity. */
    }
    chunk = [];
    size = prefix.join(' ').length + 1;
  };
  for (const path of new Set(paths)) {
    if (size + path.length + 1 >= BLOB_ARGV_MAX_CHARS) query();
    // A single oversized argument cannot be queried within the bound.
    if (size + path.length + 1 >= BLOB_ARGV_MAX_CHARS) continue;
    chunk.push(path);
    size += path.length + 1;
  }
  query();
  return blobs;
}
