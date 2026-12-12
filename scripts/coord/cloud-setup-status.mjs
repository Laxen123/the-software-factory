#!/usr/bin/env node
// Prints how this cloud box's setup script went (plan 6578): one SETUP- line per finding.
// It is a report only: it always exits 0 and has no way to stop a routine, a push, a land or a
// deploy; adding one needs the operator's yes by plan. Built-ins only: it runs before any install.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const DEFAULT_STATUS_FILE = '/root/.cloud-setup-status';
export const STATUS_FILE_ENV = 'CLOUD_SETUP_STATUS_FILE';

// Turns the status file text (null when there is no file) into the SETUP- lines.
export function setupStatusLines(text) {
  if (text === null || text === undefined) return ['SETUP-UNKNOWN: no status file'];
  const lines = String(text)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const out = [];
  let okCount = 0;
  let done = false;
  let started = false;
  let lastStep = null;
  let recognised = 0;
  for (const line of lines) {
    let m;
    if (/^START\b/.test(line)) {
      started = true;
      recognised++;
    } else if (line === 'DONE') {
      done = true;
      recognised++;
    } else if ((m = /^OK (\S+)$/.exec(line))) {
      okCount++;
      lastStep = m[1];
      recognised++;
    } else if ((m = /^FAILED (\S+) rc=(\S+)$/.exec(line))) {
      out.push(`SETUP-FAILED: ${m[1]} rc=${m[2]}`);
      lastStep = m[1];
      recognised++;
    } else if ((m = /^SKIPPED (\S+) needs=(\S+)$/.exec(line))) {
      out.push(`SETUP-SKIPPED: ${m[1]} needs ${m[2]}`);
      lastStep = m[1];
      recognised++;
    }
  }
  if (recognised === 0) return ['SETUP-UNKNOWN: status file unreadable'];
  if (!done)
    out.push(`SETUP-INCOMPLETE: stopped after ${lastStep ?? (started ? 'start' : 'unknown')}`);
  if (out.length === 0) out.push(`SETUP-OK: ${okCount} steps`);
  return out;
}

// Never throws and always returns 0.
export function main({
  env = process.env,
  readFile = (f) => readFileSync(f, 'utf8'),
  log = (l) => console.log(l),
} = {}) {
  try {
    let text = null;
    try {
      text = readFile(env[STATUS_FILE_ENV] || DEFAULT_STATUS_FILE);
    } catch {
      text = null;
    }
    for (const line of setupStatusLines(text)) log(line);
  } catch {
    // a report must never stop anything
  }
  return 0;
}

// CLI only (not when imported by tests).
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exit(main());
}
