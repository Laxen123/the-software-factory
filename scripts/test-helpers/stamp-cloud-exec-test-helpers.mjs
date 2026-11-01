// scripts/test-helpers/stamp-cloud-exec-test-helpers.mjs — the isolated-repo fixture shared by the stamp-cloud-exec test siblings (plan 4702 split).

import { isolatedRepoFactory } from './isolated-plan-repo.mjs';

export const DEFAULT_BODY = [
  '---',
  'summary: Test plan for stamp-cloud-exec',
  'seedWrite: false',
  '---',
  '',
  '> 🟩 **SEED-WRITE: no**',
  '> 💰 **Cost forecast:** $0',
  '',
  '**Status:** 📋 READY — opened 2026-07-13.',
  '',
  '# 1000-Other-foo',
  '',
  'Body.',
  '',
].join('\n');

// The shared isolated-plan-repo scaffold with this suite's defaults baked in; the
// `stampCloudExec` key is the COPIED tool inside the temp repo (run that copy,
// never the real tool). `coordConfig` (plan 3958) gives the fixture a `cloudRepos`
// registry keyed `hobby-main` with synthetic values (never this project's real
// registered repo/owner/token-env-var literals) — the copied stamp-cloud-exec.mjs
// imports the copied cloud-repos-lib.mjs, which now self-resolves its registry from
// THIS temp repo's own coord.config.json (see cloud-repos-lib.mjs's header), so the
// `--repos hobby-main` subprocess cases below need that key registered here to pass.
export const makeIsolatedRepo = isolatedRepoFactory({
  prefix: 'stampcloud',
  basename: '1000-Other-foo.md',
  body: DEFAULT_BODY,
  tools: { stampCloudExec: 'stamp-cloud-exec.mjs' },
  coordConfig: {
    cloudRepos: [
      {
        key: 'hobby-main',
        url: 'https://example.invalid/hobby-main',
        dir: 'hobby-main',
        tokenEnv: 'TEST_CLOUD_REPO_PAT',
        note: 'Synthetic fixture row for the isolated-plan-repo test scaffold.',
      },
    ],
  },
});
