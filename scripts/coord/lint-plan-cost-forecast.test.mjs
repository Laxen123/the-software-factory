// scripts/lint-plan-cost-forecast.test.mjs — unit tests for the pure
// findPlansMissingCost selector. Mirrors queue-drain.test.mjs (node:test,
// no fs/git). The parsing itself is covered by queue-drain.test.mjs's
// parseCost cases; here we assert the lint's flag-or-pass decision.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findPlansMissingCost } from './lint-plan-cost-forecast.mjs';

const withCost = (slug, line) => ({
  path: `docs/superpowers/plans/ready/${slug}`,
  content: `> 🟩 **SEED-WRITE: NO** — test.\n\n> 💰 **Cost forecast:** ${line}\n\n# ${slug}\n`,
});
const noCost = (slug) => ({
  path: `docs/superpowers/plans/ready/${slug}`,
  content: `> 🟩 **SEED-WRITE: NO** — test.\n\n# ${slug}\n`,
});

test('flags a ready plan with no cost banner', () => {
  assert.deepEqual(findPlansMissingCost([noCost('900-x-test.md')]), ['900-x-test.md']);
});

test('passes $0 / ~$2 / ~$85 / no-LLM banners (same parser the drain uses)', () => {
  assert.deepEqual(
    findPlansMissingCost([
      withCost('901-a.md', '$0 — frontend-only; no LLM/API/scraping spend.'),
      withCost('902-b.md', '~$2 — Google Geocoding (low-hundreds reqs, under $5).'),
      withCost('903-c.md', '~$85 — needs a claude -p fan-out; operator-scoped.'),
      withCost('904-d.md', 'No LLM spend.'),
    ]),
    [],
  );
});

test('flags prose-only / TBD cost text as unparseable', () => {
  assert.deepEqual(findPlansMissingCost([withCost('905-e.md', 'TBD — operator to estimate.')]), [
    '905-e.md',
  ]);
});

test('reports only the offending plans in a mixed batch', () => {
  assert.deepEqual(
    findPlansMissingCost([withCost('906-ok.md', '$0 — fine.'), noCost('907-bad.md')]),
    ['907-bad.md'],
  );
});

import { makeIsolatedRepo } from '../test-helpers/isolated-plan-repo.mjs';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

test('pushed master repair is judged at its local tip; drifted master, branches, deletes and hand runs refuse', () => {
  const f = makeIsolatedRepo({
    prefix: 'pushed-policy',
    basename: '001-One.md',
    body: '> 💰 **Cost forecast:** $0 — fixture.\n\n# One\n',
    coordConfig: { handoffDir: 'docs/handoff', planStore: { authority: 'coord/plans' } },
  });
  try {
    const env = { ...process.env };
    delete env.PUSH_REFS_FILE;
    const run = (name, args = [], childEnv = env) =>
      spawnSync(
        process.execPath,
        [name === 'plan-store-ref.mjs' ? join(f.scriptsDir, name) : f.toolPath(name), ...args],
        { cwd: f.dir, env: childEnv, encoding: 'utf8' },
      );
    const source = f.g('rev-parse', 'HEAD').trim();
    const imported = run('plan-store-ref.mjs', ['import', '--ready', '--code-land-sha', source]);
    assert.equal(imported.status, 0, imported.stderr);
    writeFileSync(join(f.dir, f.srcRel), '# legacy edit\n');
    f.g('add', f.srcRel);
    f.g('commit', '-qm', 'drift');
    f.g('push', '-q', 'origin', 'master');
    const drifted = f.g('rev-parse', 'HEAD').trim();
    f.g('restore', '--source', source, '--', f.srcRel);
    f.g('add', f.srcRel);
    f.g('commit', '-qm', 'repair');
    const repaired = f.g('rev-parse', 'HEAD').trim();
    const refs = join(f.dir, 'push-refs');
    for (const [sha, remote, expected] of [
      [repaired, 'refs/heads/master', 0],
      [drifted, 'refs/heads/master', 2],
      [repaired, 'refs/heads/worktree-fixture', 2],
      ['0'.repeat(40), 'refs/heads/master', 2],
    ]) {
      writeFileSync(refs, `refs/heads/master ${sha} ${remote} ${drifted}\n`);
      const result = run('lint-plan-cost-forecast.mjs', [], { ...env, PUSH_REFS_FILE: refs });
      assert.equal(result.status, expected, result.stderr);
      if (expected) assert.match(result.stderr, /legacy-authority-drift/);
    }
    const hand = run('lint-plan-cost-forecast.mjs');
    assert.equal(hand.status, 2, hand.stderr);
    assert.match(hand.stderr, /legacy-authority-drift/);

    // The same pushed-tip policy accepts the complete Phase 4 deletion before
    // origin/master advances; ordinary post-land reads then use the retired tree.
    f.g('push', '-q', 'origin', 'master');
    const finalized = run('plan-store-ref.mjs', ['finalize', '--evidence', '{"fixture":true}']);
    assert.equal(finalized.status, 0, finalized.stderr);
    writeFileSync(join(f.dir, '.gitignore'), '/docs/superpowers/plans/**\n');
    f.g('rm', '--cached', '--', f.srcRel);
    f.g('add', '.gitignore');
    f.g('commit', '-qm', 'retire projection');
    const retired = f.g('rev-parse', 'HEAD').trim();
    writeFileSync(refs, `refs/heads/master ${retired} refs/heads/master ${repaired}\n`);
    const retiringPush = run('lint-plan-cost-forecast.mjs', [], { ...env, PUSH_REFS_FILE: refs });
    assert.equal(retiringPush.status, 0, retiringPush.stderr);
    f.g('push', '-q', 'origin', 'master');
    const retiredHand = run('lint-plan-cost-forecast.mjs');
    assert.equal(retiredHand.status, 0, retiredHand.stderr);
    const forged = 'docs/superpowers/plans/ready/002-Forged.md';
    writeFileSync(join(f.dir, forged), '# Forged\n');
    f.g('add', '-f', forged);
    f.g('commit', '-qm', 'force-add projection');
    f.g('push', '-q', 'origin', 'master');
    const refused = run('lint-plan-cost-forecast.mjs');
    assert.equal(refused.status, 2, refused.stderr);
    assert.match(refused.stderr, /legacy-authority-drift.*002-Forged.md.*git rm --cached/);
  } finally {
    f.cleanup();
  }
});
