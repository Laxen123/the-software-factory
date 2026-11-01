// scripts/coord/land/deadline-watchdog.test.mjs — name-paired test for
// scripts/coord/land/deadline-watchdog.mjs (plan 5397, the land deadline's backstop).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseWatchdogArgs, runWatchdog } from './deadline-watchdog.mjs';
import { isPidAlive, processState } from '../kill-tree.mjs';

const WATCHDOG = fileURLToPath(new URL('./deadline-watchdog.mjs', import.meta.url));

function clock(t0 = 0) {
  let t = t0;
  return { now: () => t, sleep: async (ms) => void (t += ms) };
}

test('parseWatchdogArgs: --pid and --at are required, --kill-grace defaults', () => {
  assert.deepEqual(parseWatchdogArgs(['--pid', '42', '--at', '1000']), {
    pid: 42,
    atMs: 1000,
    killGraceMs: 5000,
  });
  assert.equal(parseWatchdogArgs(['--pid', '42', '--at', '1', '--kill-grace', '0']).killGraceMs, 0);
  assert.throws(() => parseWatchdogArgs(['--at', '1000']), /--pid/);
  assert.throws(() => parseWatchdogArgs(['--pid', '42']), /--at/);
});

test('a land that ends before the deadline is never touched', async () => {
  const c = clock();
  let alive = true;
  const calls = [];
  const verdict = await runWatchdog({
    pid: 7,
    atMs: 10_000,
    killGraceMs: 500,
    ...c,
    isAlive: () => {
      if (c.now() >= 3000) alive = false;
      return alive;
    },
    platform: 'linux',
    killChildren: () => calls.push('children'),
    killPid: () => calls.push('land'),
  });
  assert.equal(verdict, 'gone');
  assert.deepEqual(calls, []);
});

test('POSIX: children first, then the land once the grace runs out', async () => {
  const c = clock();
  const calls = [];
  const verdict = await runWatchdog({
    pid: 7,
    atMs: 2000,
    killGraceMs: 500,
    ...c,
    isAlive: () => true,
    platform: 'linux',
    killChildren: (p) => calls.push(['children', p, c.now()]),
    killPid: (p) => calls.push(['land', p, c.now()]),
  });
  assert.equal(verdict, 'killed');
  assert.equal(calls[0][0], 'children');
  assert.equal(calls[1][0], 'land');
  assert.ok(calls[1][2] - calls[0][2] >= 500, 'the land is killed only after the grace');
});

test('POSIX: a land that ends during the grace is not killed again', async () => {
  const c = clock();
  let alive = true;
  const calls = [];
  const verdict = await runWatchdog({
    pid: 7,
    atMs: 1000,
    killGraceMs: 500,
    ...c,
    isAlive: () => alive,
    platform: 'linux',
    killChildren: () => {
      calls.push('children');
      alive = false; // a killed child unblocks the land into its own seam
    },
    killPid: () => calls.push('land'),
  });
  assert.equal(verdict, 'killed');
  assert.deepEqual(calls, ['children']);
});

test('win32: one whole-tree kill', async () => {
  const c = clock();
  const calls = [];
  await runWatchdog({
    pid: 7,
    atMs: 1000,
    killGraceMs: 500,
    ...c,
    isAlive: () => true,
    platform: 'win32',
    killTree: (p) => calls.push(['tree', p]),
    killChildren: () => calls.push('children'),
    killPid: () => calls.push('land'),
  });
  assert.deepEqual(calls, [['tree', 7]]);
});

// The real kill, POSIX only (win32 is the taskkill branch above): a "land" blocked in an
// UNCAPPED sync child — the case the in-process timer cannot reach — is ended with its child.
test(
  'the CLI kills a land blocked in a sync child, child and land both gone',
  { skip: process.platform === 'win32' },
  async () => {
    const land = spawn(
      process.execPath,
      [
        '-e',
        `const { spawnSync } = require('node:child_process');
       const c = spawnSync(process.execPath, ['-e', 'console.log(process.pid); setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'ignore'] });
       setInterval(() => {}, 1000); // keeps running after its child dies, so the land kill is exercised`,
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const childPid = await new Promise((resolve) =>
      land.stdout.once('data', (b) => resolve(Number(String(b).trim()))),
    );
    const landExit = new Promise((resolve) => land.once('exit', (code, signal) => resolve(signal)));
    const r = spawnSync(
      process.execPath,
      [
        WATCHDOG,
        '--pid',
        String(land.pid),
        '--at',
        String(Date.now() + 100),
        '--kill-grace',
        '100',
      ],
      { timeout: 20_000 },
    );
    assert.equal(r.status, 3, 'the watchdog reports it killed the land');
    assert.equal(await landExit, 'SIGKILL');
    const childGone = isPidAlive({ pid: childPid }) === false || processState(childPid) === 'Z';
    assert.ok(childGone, `child ${childPid} must be gone`);
  },
);

test('the CLI exits 0 at once when the land is already gone', () => {
  const dead = spawnSync(process.execPath, ['-e', '0']).pid;
  const r = spawnSync(
    process.execPath,
    [WATCHDOG, '--pid', String(dead), '--at', String(Date.now() + 60_000)],
    { timeout: 20_000 },
  );
  assert.equal(r.status, 0);
});
