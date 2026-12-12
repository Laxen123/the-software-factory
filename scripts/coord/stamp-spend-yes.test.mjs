// New test file justification: name-paired CLI coverage for the new stamp-spend-yes module.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isolatedRepoFactory, runTool } from '../test-helpers/isolated-plan-repo.mjs';

const body =
  '---\nsummary: Spend fixture\nblockedBy: [500]\nblockedReason: plan 500 landing\n---\n\n' +
  '> 🟩 **SEED-WRITE: NO**\n\n> 💰 **Cost forecast:** Cash $0 · Claude $150\n\n' +
  '**Blocked-by:** plan 500 landing\n\n# Spend fixture\n';
const makeRepo = isolatedRepoFactory({
  prefix: 'stamp-spend-yes',
  basename: '1000-Other-spend.md',
  body,
  coordConfig: { operatorSpendCeilingUsd: 100 },
  tools: { stampSpendYes: 'stamp-spend-yes.mjs' },
});
const on = ['--on', '2026-11-29'];

test('stamp-spend-yes previews and stamps a waiting-blocked plan', () => {
  const repo = makeRepo({ startFolder: 'waiting-blocked' });
  try {
    const run = (args) => runTool(repo.dir, ['1000', ...args], repo.stampSpendYes);
    const dry = run([...on, '--dry']);
    assert.equal(dry.code, 0, dry.stderr);
    assert.match(dry.stdout, /spendYesClaude: 150/);
    assert.equal(repo.g('show', `origin/master:${repo.srcRel}`), body);
    const result = run(on);
    assert.equal(result.code, 0, result.stderr);
    repo.g('fetch', '-q', 'origin', 'master');
    const stamped = repo.g('show', `origin/master:${repo.srcRel}`);
    assert.match(stamped, /^spendYesClaude: 150$/m);
    assert.match(stamped, /^spendYesOn: 2026-11-29$/m);
    assert.doesNotMatch(stamped, /^spendYesCash:/m);
    assert.equal(run(on).code, 1);
  } finally {
    repo.cleanup();
  }
});

for (const [folder, args, error] of [
  ['ready', [], /--on/],
  ['ready', ['--on', '2026-02-30'], /--on/],
  ['ready', ['--on', '9999-01-01'], /--on/],
  ['in-progress', on, /in-progress/],
  ['archive', on, /archive/],
]) {
  test(`stamp-spend-yes refuses ${folder} with ${args.join(' ') || 'no date'}`, () => {
    const repo = makeRepo({ startFolder: folder });
    try {
      const res = runTool(repo.dir, ['1000', ...args], repo.stampSpendYes);
      assert.notEqual(res.code, 0);
      assert.match(res.stderr, error);
    } finally {
      repo.cleanup();
    }
  });
}
