// scripts/coord/cpu-class-run.test.mjs — name-pair of the new cpu-class-run.mjs (plan 4390 D2).
// Every external input is injected: no real queue read, no real setPriority, no test-queue ticket.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { runWithCpuClass, parseArgs } from './cpu-class-run.mjs';

function fakeChild(pid = 4321) {
  const child = new EventEmitter();
  child.pid = pid;
  return child;
}

function harness({ yieldToHead, exit = { code: 0 }, spawnError = null, pid = 4321 }) {
  const calls = { spawn: [], apply: [] };
  const child = fakeChild(pid);
  return {
    calls,
    opts: {
      resolve: () => ({ tier: 'medium', yieldToHead }),
      spawn: (cmd, args, spawnOpts) => {
        calls.spawn.push({ cmd, args, spawnOpts });
        queueMicrotask(() => {
          if (spawnError) child.emit('error', spawnError);
          else child.emit('close', exit.code);
        });
        return child;
      },
      apply: (p, tier, o) => {
        calls.apply.push({ pid: p, tier, yieldToHead: o.yieldToHead });
        return o.yieldToHead;
      },
      warn: () => {},
    },
  };
}

test('parseArgs: optional leading -- is dropped; the command and its args pass through verbatim', () => {
  assert.deepEqual(parseArgs(['--', 'python', '-m', 'x', '-k', 'a b']), {
    cmd: 'python',
    args: ['-m', 'x', '-k', 'a b'],
  });
  assert.deepEqual(parseArgs(['node', '--', 'y']), { cmd: 'node', args: ['--', 'y'] });
  assert.equal(parseArgs([]).cmd, null);
});

test('demotes the spawned pid when yieldToHead is true and leaves it untouched otherwise', async () => {
  for (const yieldToHead of [true, false]) {
    const h = harness({ yieldToHead });
    const code = await runWithCpuClass('echo', ['hi'], h.opts);
    assert.equal(code, 0);
    assert.equal(h.calls.apply.length, 1);
    assert.equal(h.calls.apply[0].pid, 4321);
    assert.equal(h.calls.apply[0].yieldToHead, yieldToHead);
    assert.deepEqual(h.calls.spawn[0].args, ['hi']);
    assert.equal(h.calls.spawn[0].spawnOpts.stdio, 'inherit');
  }
});

test('forwards the child exit code and a spawn failure (no stdout writes)', async () => {
  const red = await runWithCpuClass(
    'x',
    [],
    harness({ yieldToHead: false, exit: { code: 7 } }).opts,
  );
  assert.equal(red, 7);
  const sig = await runWithCpuClass(
    'x',
    [],
    harness({ yieldToHead: false, exit: { code: null } }).opts,
  );
  assert.equal(sig, 1, 'a signal death is never reported as green');
  let warned = '';
  const h = harness({ yieldToHead: false, spawnError: new Error('ENOENT') });
  const failed = await runWithCpuClass('nope', [], { ...h.opts, warn: (m) => (warned += m) });
  assert.equal(failed, 1);
  assert.match(warned, /failed to spawn nope/);
});

test('takes no test-queue ticket while executing a command', async () => {
  const { execFileSync } = await import('node:child_process');
  const url = new URL('./cpu-class-run.mjs', import.meta.url).href;
  const result = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { registerHooks } from 'node:module';
    import { EventEmitter } from 'node:events';
    registerHooks({ resolve(specifier, context, next) {
      if (/test-queue|queued-run/.test(specifier)) throw new Error('unexpected queue access');
      return next(specifier, context);
    } });
    const { runWithCpuClass } = await import(${JSON.stringify(url)});
    const code = await runWithCpuClass('fixture', ['arg'], {
      resolve: () => ({tier:'medium',yieldToHead:false}),
      apply: () => {},
      spawn: () => { const c = new EventEmitter(); c.pid = 123; queueMicrotask(() => c.emit('close', 7)); return c; },
    });
    console.log(code);
  `,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(result.trim(), '7');
});
