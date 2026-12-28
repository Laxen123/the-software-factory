#!/usr/bin/env node
// Local interactive sessions share one daily reminder per draft across worktrees.
import { readFileSync, openSync, closeSync, unlinkSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { atomicWriteJsonSync } from '../coord/atomic-write.mjs';
import { resolveCommonDirPath } from '../coord/lock-path.mjs';
import { isCloudSession } from '../coord/session-env.mjs';
import { isHeadlessInvocation } from './lib/loader-common.mjs';
import { listDrafts, formatDraft } from '../coord/drafts-status.mjs';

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

export async function onStart({
  dir = process.cwd(),
  env = process.env,
  now = Date.now(),
  out = console.log,
  file,
  read,
  log,
} = {}) {
  if (isCloudSession(env) || isHeadlessInvocation(env)) return 0;
  try {
    const rows = await listDrafts(dir, { fetch: false, staleOnly: true, now, read, log });
    if (!rows.length) return 0;
    let fresh = rows;
    try {
      const path = file ?? join(resolveCommonDirPath({ anchor: dir }), 'drafts-shown.json');
      fresh = due(rows, path, new Date(now).toDateString());
    } catch {
      /* Unavailable shared state must not hide a draft. */
    }
    if (fresh.length)
      out(
        [
          'In your first reply, show the operator these drafts and their open choices. Never decide or move one on your own.',
          ...fresh.map(formatDraft),
        ].join('\n'),
      );
  } catch {
    /* Missing or unreadable local plan history never blocks a session. */
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = await onStart();
