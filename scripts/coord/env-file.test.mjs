import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parseEnvFile } from './env-file.mjs';

// Name-paired test for the shared parser, using the Python parser's contract too.
const fixtures = JSON.parse(
  readFileSync(new URL('./env-file-contract.json', import.meta.url), 'utf8'),
);

for (const { name, text, expect } of fixtures) {
  test(name, () => {
    assert.deepEqual(parseEnvFile(text), expect);
  });
}
