// plan 5394: the migrated CLI had no name-paired test, so the push gate would select nothing
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from './exec-model-default.mjs';

const mkdtempSync = trackedMkdtempSync();

for (const [name, argv, message] of [
  ['show extra argument', ['show', 'extra'], /positional arguments/],
  ['set missing reason', ['set', 'claude'], /missing required flag --reason/],
  ['set flag-shaped reason', ['set', 'claude', '--reason', '--x'], /flag-shaped value/],
])
  test(`CLI refuses ${name} with exit code 1`, (t) => {
    const errors = [];
    t.mock.method(console, 'error', (message) => errors.push(message));
    assert.equal(main(argv, { togglePath: '/must-not-be-read-or-written' }), 1);
    assert.match(errors.join('\n'), message);
  });

test('CLI accepts joined flag-shaped reason and writes only the injected temp toggle', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'exec-model-default-5394-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.method(console, 'log', () => {});
  const togglePath = join(dir, 'toggle.json');
  writeFileSync(
    togglePath,
    JSON.stringify({ defaultLane: 'sol', since: '2026-10-27', ruling: 'fixture' }),
  );
  assert.equal(main(['set', 'claude', '--reason=--x'], { togglePath }), 0);
  const written = JSON.parse(readFileSync(togglePath, 'utf8'));
  assert.equal(written.defaultLane, 'claude');
  assert.equal(written.ruling, '--x');
});
