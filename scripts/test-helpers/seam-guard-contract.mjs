// Shared contract for the makeSeamGuard gates; samples stay with each gate.
import { test } from 'node:test';
import assert from 'node:assert/strict';

export const globToRx = (spec) => {
  const glob = spec.replace(/^:\(glob\)/, '');
  const rx = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '<GLOBSTAR>')
    .replace(/\*/g, '[^/]*')
    .replace(/<GLOBSTAR>/g, '(?:.*/)?');
  return new RegExp(`^${rx}$`);
};

export function registerSeamGuardContract(
  name,
  guard,
  { pathspecRepresentatives, renameSample, removedLineSample, fixtureSample },
) {
  test(`${name}: every inScope()-accepted path is covered by a SCOPE_PATHSPECS glob`, () => {
    const rxs = guard.SCOPE_PATHSPECS.map(globToRx);
    for (const path of pathspecRepresentatives) {
      assert.equal(guard.inScope(path), true, `${path} should be in scope`);
      assert.ok(
        rxs.some((rx) => rx.test(path)),
        `${path} is inScope() but NO pathspec covers it — the guard cannot see its diff`,
      );
    }
  });

  for (const sample of [renameSample, removedLineSample, fixtureSample]) {
    if (sample === undefined) continue;
    test(`${name}: ${sample.title}`, () => {
      assert.deepEqual(guard.findViolations(sample.diff, new Set()), []);
    });
  }
}
