// plan 4533. NEW-FILE JUSTIFICATION: name-pair of the new worktree-install.mjs module.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { pnpmInstallAttempt, worktreeInstall } from './worktree-install.mjs';

// plan 4533 (review round 1): the shared attempt keeps the injected runner and stdio seam.
test('pnpmInstallAttempt: returns the runner result and forwards custom stdio for a plain retry', () => {
  const calls = [];
  const result = pnpmInstallAttempt('/worktree with spaces', {
    retry: true,
    platform: 'linux',
    stdio: 'pipe',
    run: (...args) => {
      calls.push(args);
      return 'installed';
    },
  });
  assert.equal(result, 'installed');
  assert.deepEqual(calls, [
    [
      'pnpm',
      ['install'],
      { cwd: '/worktree with spaces', stdio: 'pipe', timeout: 600_000, shell: false },
    ],
  ]);
});

test('worktreeInstall: offline-first success exits 0 without retrying', () => {
  const calls = [];
  const code = worktreeInstall('/worktree with spaces', {
    platform: 'linux',
    run: (...args) => calls.push(args),
  });
  assert.equal(code, 0);
  assert.deepEqual(calls, [
    [
      'pnpm',
      ['install', '--prefer-offline'],
      { cwd: '/worktree with spaces', stdio: 'inherit', timeout: 600_000, shell: false },
    ],
  ]);
});

test('worktreeInstall: one plain retry after the offline-first failure exits 0', () => {
  const calls = [];
  const messages = [];
  const code = worktreeInstall('/worktree', {
    platform: 'linux',
    log: (s) => messages.push(s),
    run: (...args) => {
      calls.push(args);
      if (calls.length === 1) throw new Error('offline store unavailable');
    },
  });
  assert.equal(code, 0);
  assert.deepEqual(calls, [
    [
      'pnpm',
      ['install', '--prefer-offline'],
      { cwd: '/worktree', stdio: 'inherit', timeout: 600_000, shell: false },
    ],
    ['pnpm', ['install'], { cwd: '/worktree', stdio: 'inherit', timeout: 600_000, shell: false }],
  ]);
  assert.deepEqual(messages, [], 'a successful retry never reports a failed heal');
});

test('worktreeInstall: two failed attempts exit 1 and report the final cause', () => {
  const calls = [];
  const messages = [];
  const code = worktreeInstall('/worktree', {
    platform: 'linux',
    log: (s) => messages.push(s),
    run: (...args) => {
      calls.push(args);
      throw new Error(calls.length === 1 ? 'offline store unavailable' : 'registry unavailable');
    },
  });
  assert.equal(code, 1);
  assert.deepEqual(
    calls.map(([, args]) => args),
    [['install', '--prefer-offline'], ['install']],
  );
  assert.equal(messages.length, 1);
  assert.match(messages[0], /both install attempts failed in "\/worktree": registry unavailable/);
});

test('worktreeInstall: Windows uses the pnpm.cmd shell on both attempts', () => {
  const calls = [];
  const code = worktreeInstall('C:\\worktree with spaces', {
    platform: 'win32',
    run: (...args) => {
      calls.push(args);
      if (calls.length === 1) throw new Error('offline store unavailable');
    },
  });
  assert.equal(code, 0);
  assert.equal(calls.length, 2);
  for (const [command, , options] of calls) {
    assert.equal(command, 'pnpm');
    assert.deepEqual(options, {
      cwd: 'C:\\worktree with spaces',
      stdio: 'inherit',
      timeout: 600_000,
      shell: true,
    });
  }
});

test('worktreeInstall: a missing path exits 2 without attempting an install', () => {
  const messages = [];
  const code = worktreeInstall(undefined, {
    run: () => assert.fail('a usage error must never start pnpm'),
    log: (s) => messages.push(s),
  });
  assert.equal(code, 2);
  assert.deepEqual(messages, ['Usage: node scripts/worktree-install.mjs <worktree-path>\n']);
});

test('CLI: the scripts/worktree-install.mjs shim exits 2 on a missing path and names the required worktree path', () => {
  const script = fileURLToPath(new URL('../worktree-install.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Usage: node scripts\/worktree-install\.mjs <worktree-path>/);
  assert.equal(result.stdout, '');
});
