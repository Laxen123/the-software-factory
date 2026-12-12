// scripts/ensure-bin-shims.test.mjs — unit + scripted-race tests for the plan-1874 reader-side
// .bin preflight. Every fixture is a synthetic temp tree — nothing touches the real node_modules
// or the shared .git. (The install-lock wait and its race tests went with plan 6109.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  shimPresent,
  missingShims,
  healLine,
  ensureShims,
  parseBackoffs,
  EXIT_TEAR,
  main,
} from './ensure-bin-shims.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();

const tmp = (prefix) => mkdtempSync(join(tmpdir(), prefix));

function makeRoot({ shims = [], gitDir = true } = {}) {
  const root = tmp('ensure-bin-');
  const bin = join(root, 'node_modules', '.bin');
  mkdirSync(bin, { recursive: true });
  for (const s of shims) writeFileSync(join(bin, s), '#!/bin/sh\n');
  if (gitDir === true) mkdirSync(join(root, '.git'));
  else if (gitDir === 'file') writeFileSync(join(root, '.git'), 'gitdir: ../..');
  return root;
}

test('shimPresent/missingShims: any extension form counts; all-forms-absent is missing', () => {
  const root = makeRoot({ shims: ['prettier.CMD'] });
  assert.equal(shimPresent(root, 'prettier'), true);
  assert.equal(shimPresent(root, 'lint-staged'), false);
  assert.deepEqual(missingShims(root, ['prettier', 'lint-staged']), ['lint-staged']);
  rmSync(root, { recursive: true, force: true });
});

test('healthy fast path: exit 0, never sleeps', () => {
  const root = makeRoot({ shims: ['lint-staged'] });
  let slept = 0;
  const code = ensureShims({
    root,
    names: ['lint-staged'],
    _sleep: () => {
      slept++;
    },
  });
  assert.equal(code, 0);
  assert.equal(slept, 0);
  rmSync(root, { recursive: true, force: true });
});

test('persistent tear: exit EXIT_TEAR with the install-main heal line (main checkout)', () => {
  const root = makeRoot({ shims: [] });
  const logs = [];
  const code = ensureShims({
    root,
    names: ['prettier'],
    backoffsMs: [0, 0],
    log: (m) => logs.push(m),
    _sleep: () => {},
  });
  assert.equal(code, EXIT_TEAR);
  const heal = logs.join('\n');
  assert.match(heal, /install-main\.mjs/);
  assert.match(heal, /prettier/);
  rmSync(root, { recursive: true, force: true });
});

test('worktree root: heal line says pnpm install, not install-main (canonical discriminator injected)', () => {
  const root = makeRoot({ shims: [], gitDir: 'file' });
  const wk = (r) => healLine(r, ['lint-staged'], () => false); // canonical says: linked worktree
  assert.match(wk(root), /pnpm install/);
  assert.doesNotMatch(wk(root), /install-main\.mjs/);
  rmSync(root, { recursive: true, force: true });
});

test('parseBackoffs: default on unset, parses valid, throws loudly on NaN/negative (never reaches Atomics.wait)', () => {
  assert.deepEqual(parseBackoffs(undefined), [250, 750]);
  assert.deepEqual(parseBackoffs('0 100  250'), [0, 100, 250]);
  assert.throws(() => parseBackoffs('250 75O'), /bad ENSURE_BIN_BACKOFFS_MS/); // typo'd token → NaN
  assert.throws(() => parseBackoffs('-5'), /bad ENSURE_BIN_BACKOFFS_MS/);
  assert.throws(() => parseBackoffs('   '), /bad ENSURE_BIN_BACKOFFS_MS/);
});

test('ensureShims: a non-finite backoff smuggled in programmatically degrades to a 0ms probe, never a hang', () => {
  const root = makeRoot({ shims: [] });
  const slept = [];
  const code = ensureShims({
    root,
    names: ['prettier'],
    backoffsMs: [NaN],
    log: () => {},
    _sleep: (ms) => slept.push(ms),
  });
  assert.equal(code, EXIT_TEAR);
  assert.deepEqual(slept, [0]); // the NaN was clamped before reaching sleepSync/Atomics.wait
  rmSync(root, { recursive: true, force: true });
});

test('rewrite window: shim reappears during a backoff re-probe — exit 0', () => {
  const root = makeRoot({ shims: [] });
  const bin = join(root, 'node_modules', '.bin');
  let backoffs = 0;
  const code = ensureShims({
    root,
    names: ['prettier'],
    backoffsMs: [0, 0],
    log: () => {},
    _sleep: () => {
      backoffs++;
      if (backoffs === 2) writeFileSync(join(bin, 'prettier'), '#!/bin/sh\n');
    },
  });
  assert.equal(code, 0);
  rmSync(root, { recursive: true, force: true });
});

test('main: --root followed by another flag, or by nothing, is a loud argument error (never a tear verdict)', () => {
  assert.throws(() => main(['--root', '--bad', 'eslint']), /--root needs a path/);
  assert.throws(() => main(['eslint', '--root']), /--root needs a path/);
  assert.throws(() => main(['--root', '', 'eslint']), /--root needs a path/);
  assert.throws(() => main(['--root', '  ', 'eslint']), /--root needs a path/);
});
