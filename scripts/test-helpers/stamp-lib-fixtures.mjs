// Shared fixtures for the paired and daily-only test siblings (plan 5687).

import { writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { isolatedRepoFactory } from './isolated-plan-repo.mjs';
import { trackedMkdtempSync } from './tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();

// Same 💰/🟩-banner fixture shape stamp-exec-model.test.mjs uses (assertCostBannerOk /
// rewriteBlockedByHeader's SEED-WRITE anchor both need it); no `stage:` frontmatter key,
// so assertSpecReviewOk's grandfather clause (a missing stage always passes) applies and
// the tests below don't need to fabricate a spec-pass to reach ready/.
const DEFAULT_BODY = [
  '---',
  'summary: Test plan for stamp-lib',
  'seedWrite: false',
  '---',
  '',
  '> 🟩 **SEED-WRITE: no**',
  '',
  '> 💰 **Cost forecast:** $0 — no LLM/API spend.',
  '',
  '**Status:** 📋 READY — opened 2026-07-02.',
  '',
  '# 1000-Other-foo',
  '',
  'Body.',
  '',
].join('\n');

const makeIsolatedRepo = isolatedRepoFactory({
  prefix: 'stamplib',
  basename: '1000-Other-foo.md',
  body: DEFAULT_BODY,
});

// plan 4357: commit + push a tracked plan 777 so a `blockedBy: 'plan 777 …'` resolves to a real plan.
function addBlockerPlan(repo) {
  const rel = 'docs/superpowers/plans/ready/777-Other-blocker.md';
  writeFileSync(join(repo.dir, rel), '---\nsummary: x\n---\n\n# 777\n');
  repo.g('add', rel);
  repo.g('commit', '-qm', 'add blocker plan 777');
  repo.g('push', '-q', 'origin', 'master');
}

// A minimal axis literal, inlined into a generated harness script (functions can't cross
// a subprocess boundary, so every harness below is a small standalone .mjs file — same
// shape as writeSpineHarness in stamp-exec-model.test.mjs).
function axisSnippet(name, key, value) {
  return (
    `{ tool: '${name}', regenIndex: false, preflight: () => {}, ` +
    `mutateBody: (body) => body.replace('seedWrite: false', 'seedWrite: false\\n${key}: ${value}'), ` +
    `commitSubject: () => 'docs(plans): stamp 1000-Other-foo.md ${key}: ${value}', ` +
    `dryPreview: () => ['[dry] set ${key}: ${value}'] }`
  );
}

function writeHarness(repo, body) {
  // Written BESIDE the copied stamp-lib.mjs (which plan 3962 Phase 2 moved to scripts/coord/),
  // because the harness source below imports it with a bare './stamp-lib.mjs'.
  const harness = join(dirname(repo.toolPath('stamp-lib.mjs')), 'stamp-lib-t2-harness.mjs');
  writeFileSync(harness, body);
  return harness;
}

export { mkdtempSync, DEFAULT_BODY, makeIsolatedRepo, addBlockerPlan, axisSnippet, writeHarness };
