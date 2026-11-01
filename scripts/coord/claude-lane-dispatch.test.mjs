// scripts/coord/claude-lane-dispatch.test.mjs — name-pair of the genuinely new module
// scripts/coord/claude-lane-dispatch.mjs (plan 4551). A new test FILE is justified per vetapp
// CLAUDE.md: it is the name-pair of a new module, and no existing test file owns the claude
// lane's dispatch rule.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  COORD_SPINE_PATHS,
  claudeLaneDispatch,
  spinePathNamedIn,
} from './claude-lane-dispatch.mjs';

const NOTES = '## Execution notes for the drain\n\n- Step 1: do the thing.\n';

function plan(...sections) {
  return [
    '---',
    'execModel: claude',
    'stage: specced',
    '---',
    '',
    '# A plan',
    '',
    ...sections,
  ].join('\n');
}

test('COORD_SPINE_PATHS names the three plan-1704 spine scripts at their current paths', () => {
  assert.deepEqual(
    [...COORD_SPINE_PATHS],
    [
      'scripts/coord/battery-lock.mjs',
      'scripts/coord/excl-lock.mjs',
      'scripts/coord/coord-edit.mjs',
    ],
  );
  assert.ok(Object.isFrozen(COORD_SPINE_PATHS));
});

test('a plan WITH execution notes and no spine path goes whole to a worker', () => {
  const r = claudeLaneDispatch({ body: plan('## Scope', '', 'Edit scripts/foo.mjs.', '', NOTES) });
  assert.equal(r.mode, 'whole-plan-worker');
  assert.match(r.reason, /Execution notes for the drain/);
});

test('a plan WITHOUT execution notes is held by the orchestrator', () => {
  const r = claudeLaneDispatch({ body: plan('## Scope', '', 'Edit scripts/foo.mjs.') });
  assert.equal(r.mode, 'orchestrator-held');
  assert.match(r.reason, /no "## Execution notes for the drain" section/);
});

// THE plan-1704 run-time refusal. If this ever returns `whole-plan-worker`, a plan touching a
// coord mutex / write-spine script would be handed whole to a Sonnet helper, which is exactly
// what the hard gate exists to stop. Execution notes must NOT unlock it.
test('a SPINE plan WITH execution notes is still orchestrator-held (plan-1704 gate)', () => {
  for (const path of COORD_SPINE_PATHS) {
    const r = claudeLaneDispatch({
      body: plan('## Scope', '', `Rework the reap path in ${path}.`, '', NOTES),
    });
    assert.notEqual(
      r.mode,
      'whole-plan-worker',
      `spine plan naming ${path} was handed whole to a worker`,
    );
    assert.equal(r.mode, 'orchestrator-held');
    assert.match(r.reason, /plan-1704 hard gate/);
    assert.ok(r.reason.includes(path), `reason should name ${path}: ${r.reason}`);
  }
});

test('a spine path named anywhere, even in a do-not-touch list, holds the plan', () => {
  const notes =
    '## Execution notes for the drain\n\n- Do not touch scripts/coord/battery-lock.mjs.\n';
  const r = claudeLaneDispatch({
    body: plan('## Files this plan changes', '', '- scripts/foo.mjs', '', notes),
  });
  assert.equal(r.mode, 'orchestrator-held');
  assert.match(r.reason, /plan-1704 hard gate/);
});

test('a spine path inside the Files section holds the plan even with notes after it', () => {
  const r = claudeLaneDispatch({
    body: plan('## Files this plan changes', '', '- scripts/coord/battery-lock.mjs', '', NOTES),
  });
  assert.equal(r.mode, 'orchestrator-held');
  assert.match(r.reason, /plan-1704 hard gate/);
});

test('with no Files section a spine mention anywhere still holds the plan', () => {
  const r = claudeLaneDispatch({
    body: plan(
      '## Execution notes for the drain',
      '',
      '- Do not touch scripts/coord/battery-lock.mjs.',
    ),
  });
  assert.equal(r.mode, 'orchestrator-held');
});

test('a spine plan WITHOUT execution notes reports the spine path, not the missing notes', () => {
  const r = claudeLaneDispatch({ body: plan('Touches scripts/coord/excl-lock.mjs.') });
  assert.equal(r.mode, 'orchestrator-held');
  assert.match(r.reason, /excl-lock\.mjs/);
});

test('the spine match catches the basename in a backtick, a shim path, a Windows path and plain prose', () => {
  const cases = [
    ['Edit `battery-lock.mjs` reap.', 'scripts/coord/battery-lock.mjs'],
    ['The shim scripts/battery-lock.mjs re-exports it.', 'scripts/coord/battery-lock.mjs'],
    ['See scripts\\coord-edit.mjs for the entry.', 'scripts/coord/coord-edit.mjs'],
    ['excl-lock.mjs owns the primitive.', 'scripts/coord/excl-lock.mjs'],
    ['Its release path in coord-edit.mjs, not elsewhere.', 'scripts/coord/coord-edit.mjs'],
  ];
  for (const [body, expected] of cases) {
    assert.equal(spinePathNamedIn(body), expected, body);
    assert.equal(
      claudeLaneDispatch({ body: `${body}\n\n${NOTES}` }).mode,
      'orchestrator-held',
      body,
    );
  }
});

test('a longer file name that merely ends in a spine basename is not a spine path', () => {
  for (const body of [
    'Edit scripts/coord/my-battery-lock.mjs.',
    'Edit scripts/coord/install-lock.mjs and scripts/coord/worktree-lock.mjs.',
    'Edit scripts/coord/coord-editor.mjs.',
  ]) {
    assert.equal(spinePathNamedIn(body), null, body);
    assert.equal(
      claudeLaneDispatch({ body: `${body}\n\n${NOTES}` }).mode,
      'whole-plan-worker',
      body,
    );
  }
});

test('the execution-notes heading must be a real level-2 heading line', () => {
  for (const body of [
    'See the ## Execution notes for the drain section below.',
    '### Execution notes for the drain\n- x',
    '## Execution notes for the drains-to-come\n- x',
  ]) {
    assert.equal(claudeLaneDispatch({ body }).mode, 'orchestrator-held', body);
  }
  assert.equal(
    claudeLaneDispatch({ body: '##   Execution notes for the drain (spec-pass 2026-10-06)\n- x' })
      .mode,
    'whole-plan-worker',
  );
});

test('a missing or empty body is orchestrator-held, never a throw', () => {
  assert.equal(claudeLaneDispatch().mode, 'orchestrator-held');
  assert.equal(claudeLaneDispatch({}).mode, 'orchestrator-held');
  assert.equal(claudeLaneDispatch({ body: '' }).mode, 'orchestrator-held');
  assert.equal(claudeLaneDispatch({ body: null }).mode, 'orchestrator-held');
});
