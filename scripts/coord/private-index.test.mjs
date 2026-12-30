// Name pair for the shared private-index redirect probe.
import test from 'node:test';
import assert from 'node:assert/strict';
import { withPrivateIndex } from './private-index.mjs';
test('a seam dropping the environment cannot even start read-tree', () => {
  const commands = [];
  assert.throws(
    () =>
      withPrivateIndex(
        '.',
        (_, args) => {
          commands.push(args[0]);
          return 'bad';
        },
        'HEAD',
        () => assert.fail(),
      ),
    /does not pass/,
  );
  assert.deepEqual(commands, ['var']);
});
