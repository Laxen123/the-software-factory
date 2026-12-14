// scripts/coord/smoke.test.mjs — name-pair of smoke.mjs (plan 3958).
//
// Unit-tests the PURE step runner (`runSteps`) with fake step functions — no git, no npm, no
// subprocess — for the three run-shape assertions the build brief calls for: stop-at-first-
// missing-command (exit 3), stop-at-first-failure (exit 1), and all-pass (exit 0). A fourth test
// spawns the REAL CLI once, against a tiny fake kit (a stub coord-init.mjs that writes nothing),
// to prove the end-to-end wiring — argument parsing, scratch-dir setup, the mint step's
// "not shipped" detection, --json output shape — without needing any OTHER command shipped.
//
// Deliberately does NOT drive the real seven-step sequence against a real kit here — that is
// exactly what running `node scripts/coord/smoke.mjs` itself is for; a test suite re-doing that
// (network-free but still git/npm-heavy, and slow) would just be a slower, harder-to-debug copy
// of the tool it's testing.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync as fsMkdtempSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';
import { commandExcerpt, runSteps, smokeChildEnv } from './smoke.mjs';

const mkdtempSync = trackedMkdtempSync({ _mkdtempSync: fsMkdtempSync });

const SMOKE_MJS = fileURLToPath(new URL('./smoke.mjs', import.meta.url));

// A fake step whose `run` is a plain fixed-result function, for building a canned sequence
// without any of the real mint/claim/cut/... logic.
function fakeStep(name, result) {
  return { name, run: () => result };
}

test('runSteps: stops at the first command not shipped, records BLOCKED, exit 3', async () => {
  const steps = [
    fakeStep('mint', {
      ok: false,
      exitCode: null,
      blocked: true,
      note: 'command not shipped: next-plan-id',
    }),
    fakeStep('claim', { ok: true, exitCode: 0, note: 'never reached' }),
  ];
  const { records, exitCode } = await runSteps(steps, {});
  assert.equal(exitCode, 3);
  assert.deepEqual(records, [
    { step: 'mint', ok: false, exitCode: null, note: 'command not shipped: next-plan-id' },
  ]);
});

test('runSteps: a shipped step that fails stops the run, exit 1, later steps not run', async () => {
  const steps = [
    fakeStep('mint', { ok: true, exitCode: 0, note: 'minted 1' }),
    fakeStep('claim', { ok: false, exitCode: 1, note: 'claim did not win' }),
    fakeStep('cut', { ok: true, exitCode: 0, note: 'never reached' }),
  ];
  const { records, exitCode } = await runSteps(steps, {});
  assert.equal(exitCode, 1);
  assert.deepEqual(records, [
    { step: 'mint', ok: true, exitCode: 0, note: 'minted 1' },
    { step: 'claim', ok: false, exitCode: 1, note: 'claim did not win' },
  ]);
});

test('runSteps: all seven pass -> exit 0, seven records', async () => {
  const names = ['mint', 'claim', 'cut', 'commit', 'review', 'land', 'assert'];
  const steps = names.map((name) => fakeStep(name, { ok: true, exitCode: 0, note: `${name} ok` }));
  const { records, exitCode } = await runSteps(steps, {});
  assert.equal(exitCode, 0);
  assert.equal(records.length, 7);
  assert.deepEqual(
    records.map((r) => r.step),
    names,
  );
  assert.ok(records.every((r) => r.ok === true));
});

test('runSteps: ctx is shared and mutable across steps (later steps see earlier writes)', async () => {
  const steps = [
    fakeStep('mint', {}), // placeholder result object below overridden by run()
    fakeStep('claim', { ok: true, exitCode: 0, note: 'ok' }),
  ];
  // Re-wire step 1's run to actually mutate ctx and return ok, proving runSteps passes the SAME
  // ctx object through in order rather than a fresh one per step.
  steps[0].run = (ctx) => {
    ctx.planId = '9001';
    return { ok: true, exitCode: 0, note: 'minted 9001' };
  };
  steps[1].run = (ctx) => ({
    ok: ctx.planId === '9001',
    exitCode: 0,
    note: `saw planId=${ctx.planId}`,
  });
  const ctx = {};
  const { records, exitCode } = await runSteps(steps, ctx);
  assert.equal(exitCode, 0);
  assert.equal(records[1].note, 'saw planId=9001');
});

// ── CLI end-to-end (real subprocess), against a fake kit with only a coord-init STUB ───────────

function writeCoordInitStub(kitDir) {
  const initPath = join(kitDir, 'scripts', 'coord', 'coord-init.mjs');
  mkdirSync(join(kitDir, 'scripts', 'coord'), { recursive: true });
  // Writes nothing into the target, just exits 0 — the smoke CLI must still produce a valid
  // scratch demo repo (it writes its own marker file so the initial commit is never empty) and
  // correctly report the FIRST real command (next-plan-id, never copied by this stub) as not
  // shipped.
  writeFileSync(
    initPath,
    [
      '#!/usr/bin/env node',
      '// stub coord-init for smoke.test.mjs — writes nothing, exits 0.',
      '',
    ].join('\n'),
  );
  return initPath;
}

test('CLI: --kit <fake> --no-install --json against a stub coord-init -> BLOCKED at mint, exit 3', () => {
  const kitDir = mkdtempSync(join(tmpdir(), 'coord-kit-smoke-fixture-'));
  writeCoordInitStub(kitDir);

  const res = spawnSync(process.execPath, [SMOKE_MJS, '--kit', kitDir, '--no-install', '--json'], {
    encoding: 'utf8',
    timeout: 120_000,
  });

  assert.equal(res.status, 3, res.stderr);
  const out = JSON.parse(res.stdout.trim().split('\n').pop());
  assert.equal(out.kit, kitDir);
  assert.ok(typeof out.demo === 'string' && out.demo.length > 0);
  assert.equal(out.exitCode, 3);
  assert.deepEqual(out.records, [
    { step: 'mint', ok: false, exitCode: null, note: 'command not shipped: next-plan-id' },
  ]);
});

// ── plan 8039: --no-install prettier probe and plans-ref chatter filter ───────────────────────

// A stub coord-init that ships a mint command (so the smoke does not stop as "not shipped") and
// optionally a demo-local prettier package. `mintBody` is the source of scripts/next-plan-id.mjs.
function writeShippingStub(kitDir, { mintBody, withPrettier = false, withFormatWorker = false }) {
  const initPath = join(kitDir, 'scripts', 'coord', 'coord-init.mjs');
  mkdirSync(join(kitDir, 'scripts', 'coord'), { recursive: true });
  writeFileSync(
    initPath,
    [
      "import { mkdirSync, writeFileSync } from 'node:fs';",
      "import { join } from 'node:path';",
      "const target = process.argv[process.argv.indexOf('--target') + 1];",
      "mkdirSync(join(target, 'scripts'), { recursive: true });",
      `writeFileSync(join(target, 'scripts', 'next-plan-id.mjs'), ${JSON.stringify(mintBody)});`,
      withFormatWorker
        ? "mkdirSync(join(target, 'scripts', 'coord'), { recursive: true });" +
          "writeFileSync(join(target, 'scripts', 'coord', 'format-transform.mjs'), '');"
        : '',
      withPrettier
        ? "mkdirSync(join(target, 'node_modules', 'prettier'), { recursive: true });" +
          'writeFileSync(join(target, \'node_modules\', \'prettier\', \'package.json\'), \'{"name":"prettier","main":"index.js"}\');' +
          "writeFileSync(join(target, 'node_modules', 'prettier', 'index.js'), 'module.exports = {};');" +
          "writeFileSync(join(target, '.gitignore'), 'node_modules/\\n');"
        : '',
      '',
    ].join('\n'),
  );
}

function runSmoke(kitDir, extra = []) {
  return spawnSync(process.execPath, [SMOKE_MJS, '--kit', kitDir, ...extra], {
    encoding: 'utf8',
    timeout: 120_000,
    // A globally installed prettier (NODE_PATH) would satisfy the probe and hide the case.
    env: { ...process.env, NODE_PATH: '' },
  });
}

test('CLI: --no-install with a shipped mint but no prettier -> exit 2, one actionable line, no mint attempt', () => {
  const kitDir = mkdtempSync(join(tmpdir(), 'coord-kit-smoke-fixture-'));
  const marker = join(kitDir, 'mint-ran');
  writeShippingStub(kitDir, {
    withFormatWorker: true,
    mintBody: `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'x');\n`,
  });
  const res = runSmoke(kitDir, ['--no-install', '--json']);
  assert.equal(res.status, 2, res.stderr);
  const lines = res.stderr.trim().split('\n');
  assert.equal(lines.length, 1, res.stderr);
  assert.match(lines[0], /prettier/i);
  assert.match(lines[0], /without --no-install/);
  assert.equal(res.stdout.trim(), '');
  assert.equal(existsSync(marker), false);
});

test('CLI: --no-install with a shipped mint but no format worker skips the prettier probe', () => {
  const kitDir = mkdtempSync(join(tmpdir(), 'coord-kit-smoke-fixture-'));
  const marker = join(kitDir, 'mint-ran');
  writeShippingStub(kitDir, {
    mintBody: `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'x');\n`,
  });
  const res = runSmoke(kitDir, ['--no-install', '--json']);
  assert.notEqual(res.status, 2, res.stderr);
  assert.doesNotMatch(res.stderr, /prettier/i);
  assert.equal(existsSync(marker), true, 'smoke ran its normal steps, so mint was attempted');
});

test('smokeChildEnv: child steps run under the C locale so git text is untranslated', () => {
  const saved = { LC_ALL: process.env.LC_ALL, LANGUAGE: process.env.LANGUAGE };
  process.env.LC_ALL = 'sv_SE.UTF-8';
  process.env.LANGUAGE = 'sv';
  try {
    const env = smokeChildEnv();
    assert.equal(env.LC_ALL, 'C');
    assert.equal(env.LANGUAGE, 'C');
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('CLI: a failing shipped step keeps its real error within 500 chars despite plans-ref noise and a long stack', () => {
  const kitDir = mkdtempSync(join(tmpdir(), 'coord-kit-smoke-fixture-'));
  writeShippingStub(kitDir, {
    withPrettier: true,
    mintBody: [
      'const noise = "fatal: couldn\'t find remote ref refs/heads/coord/plans\\n".repeat(40);',
      "const stack = Array.from({ length: 200 }, (_, i) => `    at frame${i} (file.mjs:${i}:1)`).join('\\n');",
      "process.stderr.write(noise + 'Error: real mint failure: prettier-free fixture\\n' + stack + '\\n');",
      'process.exit(1);',
      '',
    ].join('\n'),
  });
  const res = runSmoke(kitDir, ['--no-install', '--json']);
  assert.equal(res.status, 1, res.stderr);
  const out = JSON.parse(res.stdout.trim().split('\n').pop());
  const note = out.records.at(-1).note;
  assert.equal(out.records.at(-1).step, 'mint');
  assert.ok(note.length <= 500, String(note.length));
  assert.match(note, /Error: real mint failure/);
  assert.doesNotMatch(note, /couldn't find remote ref/);
});

test('commandExcerpt: filters only first-use missing plans-ref lines; keeps the original when nothing else remains', () => {
  const noise = "fatal: couldn't find remote ref refs/heads/coord/plans";
  assert.equal(commandExcerpt(`${noise}\nError: boom\n${noise}`), 'Error: boom');
  assert.equal(commandExcerpt(`${noise}\n${noise}`), `${noise} ${noise}`);
  assert.equal(commandExcerpt('fatal: other git failure'), 'fatal: other git failure');
  assert.equal(commandExcerpt(`${'x'.repeat(900)}`).length, 500);
  assert.equal(commandExcerpt(''), '');
});
