// Shared stamp-exec-model test fixtures, moved unchanged from the original suite (plan 4699).

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isolatedRepoFactory } from './isolated-plan-repo.mjs';
import { loadCoordConfig } from '../coord/coord-config.mjs';
import { repoRootFrom } from '../coord/scripts-anchor.mjs';

// ─────────────────────────── subprocess / repo tests ───────────────────────────

// plan 4071 review fix (T2 caller): the SEED-WRITE label findPromotionBlockers'
// SEED_BANNER_ANCHOR_RX anchors on comes from coord.config.json's mutationBanner.label — read
// THIS test file's own (self-resolving) checkout once, same value every in-process call below
// sees (they import build-index-lib.mjs the same way this file does) — moved ahead of
// VERDICT_SECTION/DEFAULT_BODY/stubProseBody so `sw()` is defined before they need it.
const { mutationBanner: VETAPP_MUTATION_BANNER } = loadCoordConfig(
  repoRootFrom(import.meta.dirname),
);
// plan 3958: this module ships as-is into the public coord-kit, so VETAPP_MUTATION_BANNER.label
// resolves to the kit's neutral 'DATA-WRITE' default there, not vetapp's real 'SEED-WRITE' —
// every fixture body below that hardcodes the literal banner text runs through this helper
// instead, so it always matches whatever findPromotionBlockers' own (self-resolved, from the
// SAME checkout) anchor actually looks for. Identity function on vetapp itself.
const sw = (s) => s.replaceAll('SEED-WRITE', VETAPP_MUTATION_BANNER.label);

// plan 3943: a canonical `## Spec-pass verdict` section, satisfying the new
// findPromotionBlockers verdict check (C1-C5 tags + litmus + exit-test lines) — appended
// at the very END of both fixture bodies below so nextHeadingBoundary's "up to the next
// H2 or EOF" scan has nothing after it to accidentally truncate the section against.
const VERDICT_SECTION = [
  '## Spec-pass verdict (fixture)',
  '',
  '- C1: PASS',
  '- C2: PASS',
  '- C3: PASS',
  '- C4: PASS',
  '- C5: PASS',
  '- execModel litmus: claude.',
  '- exit test: yes.',
  '',
].join('\n');

// plan 2892: the 💰 banner is part of the default fixture now, not decoration — a
// `--spec-review` stamp validates the whole promotable state before writing, and a body
// without one is (correctly) refused. Every real plan carries both banners; the fixture
// carrying only one was what made the old default un-promotable.
const DEFAULT_BODY = [
  '---',
  'summary: Test plan for stamp-exec-model',
  'seedWrite: false',
  // plan 6580 T1: a `--spec-review` stamp refuses a plan with no `spendClass`. `data-pass`,
  // not `code-change`, because a code-change plan must also carry a files list.
  'spendClass: data-pass',
  '---',
  '',
  sw('> 🟩 **SEED-WRITE: no**'),
  '',
  '> 💰 **Cost forecast:** $0 — no LLM/API spend.',
  '',
  '**Status:** 📋 READY — opened 2026-07-02.',
  '',
  '# 1000-Other-foo',
  '',
  'Body.',
  '',
  VERDICT_SECTION,
].join('\n');

// The wedged shape the four absorbed infra-debt entries all start from: a fresh mint
// whose Status prose still says STUB. Stamping `stage: specced` over it used to strand
// the prose, and board-write-gate's Check A then refused every subsequent write.
const stubProseBody = (extra = {}) =>
  [
    '---',
    'summary: Test plan for stamp-exec-model',
    'stage: stub',
    'spendClass: data-pass',
    '---',
    '',
    ...(extra.noSeedBanner ? [] : [sw('> 🟩 **SEED-WRITE: no**'), '']),
    ...(extra.noCostBanner ? [] : ['> 💰 **Cost forecast:** $0 — no LLM/API spend.', '']),
    '**Status:** 📋 STUB — minted 2026-08-05.',
    '',
    '# 1000-Other-foo',
    '',
    'Body.',
    '',
    ...(extra.noVerdict ? [] : [VERDICT_SECTION]),
  ].join('\n');

// The shared isolated-plan-repo scaffold with this suite's defaults baked in; the
// `stampExecModel` key is the COPIED tool inside the temp repo (run that copy,
// never the real tool).
const makeIsolatedRepo = isolatedRepoFactory({
  prefix: 'stampexec',
  basename: '1000-Other-foo.md',
  body: DEFAULT_BODY,
  tools: { stampExecModel: 'stamp-exec-model.mjs' },
});

// plan 4071: the isolated fixture repo carries no coord.config.json of its own, and an
// absent mutationBanner.label degrades to the core's neutral default (`DATA-WRITE`) — not
// vetapp's own "SEED-WRITE". Every fixture body in this file (DEFAULT_BODY, stubProseBody,
// and the grillBody variants below) carries the literal `> 🟩 **SEED-WRITE: no**` banner
// line, so any invocation that reaches findPromotionBlockers' SEED_BANNER_ANCHOR_RX check
// (any `--spec-review` value) or move-plan's own Blocked-by anchor (`--move waiting-*`)
// needs the fixture repo configured with vetapp's OWN label — otherwise the anchor looks
// for a banner these bodies never wrote. Twelve call sites need this; one helper instead
// of repeating the write/add/commit/push block twelve times.
function withVetappMutationBanner(repo) {
  writeFileSync(
    join(repo.dir, 'coord.config.json'),
    JSON.stringify({ mutationBanner: VETAPP_MUTATION_BANNER }),
  );
  repo.g('add', 'coord.config.json');
  repo.g('commit', '-qm', 'plan 4071 test fixture: configure the SEED-WRITE mutation banner');
  repo.g('push', '-q', 'origin', 'master');
  return repo;
}

export {
  VETAPP_MUTATION_BANNER,
  sw,
  VERDICT_SECTION,
  DEFAULT_BODY,
  stubProseBody,
  makeIsolatedRepo,
  withVetappMutationBanner,
};
