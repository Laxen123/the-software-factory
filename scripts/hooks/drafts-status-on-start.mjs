#!/usr/bin/env node
// Local interactive sessions share one daily reminder per draft across worktrees.
//
// Which drafts are due comes from the plan store's index (plan 9531): two git calls. The plan store
// itself, and the text of a draft, are loaded only for a draft nobody has been shown today.
import { readFileSync, openSync, closeSync, unlinkSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { atomicWriteJsonSync } from '../coord/atomic-write.mjs';
import { loadCoordConfig } from '../coord/coord-config.mjs';
import { PLANS_REF } from '../coord/coord-refs.mjs';
import { resolveCommonDirPath } from '../coord/lock-path.mjs';
import { plansRootOf, readObjects, unchangedSince } from '../coord/plan-record-index.mjs';
import { isCloudSession } from '../coord/session-env.mjs';
import { isHeadlessInvocation } from './lib/loader-common.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const STALE_MS = 48 * 60 * 60 * 1000;
const REF = PLANS_REF.replace('refs/heads/', 'refs/remotes/origin/');

function due(rows, file, date) {
  let lock = file + '.' + date + '.lock';
  let fd;
  for (let attempt = 0; fd === undefined; attempt++) {
    // Allow a retry for each of the usual seven parallel starts. A broken
    // lock path (e.g. a dangling link) must not spin until the hook is killed.
    if (attempt > 7) return rows;
    try {
      fd = openSync(lock, 'wx');
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const owner = statSync(lock, { throwIfNoEntry: false });
      if (!owner) continue; // The writer finished. Retry and read what it published.
      // The hook has a ten-second deadline. While a writer is active it
      // handles the reminders. After a crash, all starts use the same next
      // lock without ever removing a lock acquired by another process.
      if (Date.now() - owner.mtimeMs < 10000) return [];
      lock += '.lock';
    }
  }
  try {
    let shown = {};
    try {
      shown = JSON.parse(readFileSync(file, 'utf8'));
      if (!shown || typeof shown !== 'object' || Array.isArray(shown)) shown = {};
    } catch {
      /* First use, or a broken file. Show the drafts. */
    }
    const fresh = rows.filter((row) => shown[row.id] !== date);
    if (fresh.length)
      atomicWriteJsonSync(file, Object.fromEntries(rows.map((row) => [row.id, date])));
    return fresh;
  } finally {
    closeSync(fd);
    unlinkSync(lock);
  }
}

// One due draft as the operator is shown it. A draft whose text cannot be read is still named.
function describe(row, text, status) {
  const age = 'over 2 days ago';
  try {
    return status.formatDraft({ ...status.draftOf(JSON.parse(text)), age });
  } catch {
    return (
      `${row.basename} (last changed ${age})\n` +
      '  Its text could not be read. Run node scripts/coord/drafts-status.mjs.'
    );
  }
}

export async function onStart({
  dir = process.cwd(),
  env = process.env,
  now = Date.now(),
  out = console.log,
  file,
  git,
} = {}) {
  if (isCloudSession(env) || isHeadlessInvocation(env)) return 0;
  try {
    const source = JSON.parse(readFileSync(join(REPO_ROOT, 'coord.config.json'), 'utf8'));
    const rows = unchangedSince(dir, {
      ref: REF,
      folder: loadCoordConfig(REPO_ROOT).lanes.drafts,
      plansRoot: plansRootOf(source),
      before: now - STALE_MS,
      git,
    }).map((row) => ({ ...row, id: row.id ?? row.key }));
    if (!rows.length) return 0;
    let fresh = rows;
    try {
      const path = file ?? join(resolveCommonDirPath({ anchor: dir }), 'drafts-shown.json');
      fresh = due(rows, path, new Date(now).toDateString());
    } catch {
      /* Unavailable shared state must not hide a draft. */
    }
    if (!fresh.length) return 0;
    let texts = [];
    let status = null;
    try {
      const names = fresh.map((row) => `${REF}:records/${row.key}.json`);
      texts = readObjects(dir, names, { git });
      status = await import('../coord/drafts-status.mjs');
    } catch {
      /* The drafts are named without their text. */
    }
    out(
      [
        'In your first reply, show the operator these drafts and their open choices. Never decide or move one on your own.',
        ...fresh.map((row, i) => describe(row, texts[i], status)),
      ].join('\n'),
    );
  } catch {
    /* Missing or unreadable local plan history never blocks a session. */
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = await onStart();
