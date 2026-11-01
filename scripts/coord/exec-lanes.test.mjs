// scripts/coord/exec-lanes.test.mjs — name-pair of the new leaf exec-lanes.mjs (plan 5364
// Finding 1). Justification for a new test file: it is the name-pair of a new module, and it
// pins the derivations (KNOWN_EXEC_LANES, MARKERS) the leaf now owns.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EXEC_LANE_TABLE, EXEC_LANE_NAMES, execLaneEntry } from './exec-lanes.mjs';
import { EXEC_LANE_TABLE as REEXPORTED } from './claim-plan-lib.mjs';
import { KNOWN_EXEC_LANES } from './exec-model-default-lib.mjs';
import { LANE_SEGMENTS } from './plan-lane-segments.mjs';

const FIELDS = [
  'lane',
  'icon',
  'label',
  'hasNativeRun',
  'batchable',
  'thinOrchestrator',
  'needsCodexTransport',
  'dispatchVerdict',
  'claimNotice',
  'generatedRoutineBody',
  'bulkTripwire',
];

test('every row carries every field, and the row key equals its lane', () => {
  for (const [key, row] of Object.entries(EXEC_LANE_TABLE)) {
    assert.deepEqual(Object.keys(row).sort(), [...FIELDS].sort(), `row ${key}`);
    assert.equal(row.lane, key);
  }
  assert.ok(Object.isFrozen(EXEC_LANE_TABLE));
});

test('claim-plan-lib re-exports the same table object', () => {
  assert.equal(REEXPORTED, EXEC_LANE_TABLE);
});

test('KNOWN_EXEC_LANES and the segment MARKERS lanes equal the table keys', () => {
  assert.deepEqual([...KNOWN_EXEC_LANES], Object.keys(EXEC_LANE_TABLE));
  assert.deepEqual([...EXEC_LANE_NAMES], Object.keys(EXEC_LANE_TABLE));
  assert.deepEqual(
    [...new Set(LANE_SEGMENTS.map((r) => r.lane))].sort(),
    [...EXEC_LANE_NAMES].sort(),
  );
});

test('per-field expected values: claude and sol', () => {
  const c = EXEC_LANE_TABLE.claude;
  assert.deepEqual(
    [c.dispatchVerdict, c.claimNotice, c.generatedRoutineBody, c.bulkTripwire],
    [true, 'claude-doctrine', true, true],
  );
  assert.deepEqual([c.hasNativeRun, c.batchable], [true, true]);
  const s = EXEC_LANE_TABLE.sol;
  assert.deepEqual(
    [s.dispatchVerdict, s.claimNotice, s.generatedRoutineBody, s.bulkTripwire],
    [false, 'codex-substitution', false, false],
  );
  assert.deepEqual([s.hasNativeRun, s.batchable, s.needsCodexTransport], [false, true, true]);
});

test('execLaneEntry is own-property only', () => {
  assert.equal(execLaneEntry('claude'), EXEC_LANE_TABLE.claude);
  for (const bad of ['constructor', 'toString', 'sonnet', '', null, undefined]) {
    assert.equal(execLaneEntry(bad), undefined, String(bad));
  }
});
