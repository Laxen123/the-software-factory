// scripts/coord/cloud-setup-status.test.mjs (plan 6578): the status reader's cases.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main, setupStatusLines, STATUS_FILE_ENV } from './cloud-setup-status.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();
const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'cloud-setup-status.mjs');

function run(fileText) {
  const dir = mkdtempSync(join(tmpdir(), 'setup-status-'));
  const file = join(dir, 'status');
  if (fileText !== null) writeFileSync(file, fileText);
  const res = spawnSync(process.execPath, [SCRIPT], {
    encoding: 'utf8',
    env: { ...process.env, [STATUS_FILE_ENV]: file },
  });
  return { code: res.status, lines: res.stdout.split('\n').filter(Boolean) };
}

test('no status file reads as unknown and exits 0', () => {
  assert.deepEqual(run(null), { code: 0, lines: ['SETUP-UNKNOWN: no status file'] });
});

test('every step OK with DONE reads as one OK line', () => {
  const r = run('START 2026-11-23T10:00:00Z\nOK a\nOK b\nOK c\nDONE\n');
  assert.deepEqual(r, { code: 0, lines: ['SETUP-OK: 3 steps'] });
});

test('FAILED and SKIPPED lines are each reported', () => {
  const r = run(
    'START x\nOK a\nFAILED pnpm-install rc=7\nSKIPPED webkit needs=pnpm-install\nDONE\n',
  );
  assert.deepEqual(r, {
    code: 0,
    lines: ['SETUP-FAILED: pnpm-install rc=7', 'SETUP-SKIPPED: webkit needs pnpm-install'],
  });
});

test('a file with no DONE line is reported incomplete after its last step', () => {
  const r = run('START x\nOK a\nOK corepack\n');
  assert.deepEqual(r, { code: 0, lines: ['SETUP-INCOMPLETE: stopped after corepack'] });
});

test('unreadable content reads as unknown and exits 0', () => {
  const r = run('\u0000\u0001 not a status file\n');
  assert.deepEqual(r, { code: 0, lines: ['SETUP-UNKNOWN: status file unreadable'] });
});

test('main returns 0 even when the reader itself throws', () => {
  const logged = [];
  const code = main({
    env: {},
    readFile: () => {
      throw new Error('boom');
    },
    log: (l) => logged.push(l),
  });
  assert.equal(code, 0);
  assert.deepEqual(logged, ['SETUP-UNKNOWN: no status file']);
  assert.equal(
    main({
      env: {},
      readFile: () => 'DONE',
      log: () => {
        throw new Error('log failed');
      },
    }),
    0,
  );
  assert.deepEqual(setupStatusLines('OK a\nDONE'), ['SETUP-OK: 1 steps']);
});
