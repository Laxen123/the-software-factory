// Plan 5687: shared fixtures for next-plan-id.test.mjs and its slow sibling.
import { execFileSync } from 'node:child_process';
import { scrubGitRepoSelectors } from '../coord/child-env.mjs';
scrubGitRepoSelectors();
import { rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MUTATION_BANNER_LABEL } from '../coord/build-index-lib.mjs';
import { trackedMkdtempSync } from './tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();

const CLI = join(
  dirname(fileURLToPath(new URL('../coord/next-plan-id.test.mjs', import.meta.url).href)),
  'next-plan-id.mjs',
);

// plan 3958: same rationale as build-index-lib.test.mjs's own `sw()` — MUTATION_BANNER_LABEL is
// the kit's neutral 'DATA-WRITE' default there, not vetapp's real 'SEED-WRITE' row, and is the
// IDENTITY function on vetapp itself (where the label really is 'SEED-WRITE').
const sw = (s) => s.replaceAll('SEED-WRITE', MUTATION_BANNER_LABEL);

// plan 4071 D1/D2: buildClaimOps takes the allowlist from `loadCoordConfig(mainDir)` — a bare
// mkdtempSync tmpdir (this file's usual direct-call fixture) carries NO coord.config.json of
// its own, so its default read is `[]` (no category gate, D1). Tests below that mean to
// exercise the REAL vetapp taxonomy drop an equivalent coord.config.json into that tmpdir first
// (writeVetappCategoryConfig), matching done-worktree.test.mjs's precedent for fixture config.
// plan 3958: this module ships as-is into the public coord-kit, so a shipped core test must not
// pin THIS repo's real coord.config.json planCategories row (the kit's own config carries none
// at all) — a fixed, portable fixture (today's real vetapp values, kept as a snapshot) instead.
const VETAPP_PLAN_CATEGORIES = {
  allowlist: ['Coord', 'Pipe', 'Infra', 'DQ', 'App', 'UI', 'SEO', 'Biz', 'MAIL', 'Other'],
  evidenceGated: ['Pipe', 'DQ', 'App', 'UI'],
};

function writeVetappCategoryConfig(dir) {
  writeFileSync(
    join(dir, 'coord.config.json'),
    JSON.stringify({ planCategories: { allowlist: VETAPP_PLAN_CATEGORIES.allowlist } }),
  );
}

// Same idea for the evidence-floor gate's OWN key — the `claim --ready` F5/R5 CLI tests below
// drive the real subprocess against a `makeCheckout()` fixture that (like the bare tmpdir
// above) carries no coord.config.json of its own.
function writeVetappEvidenceGateConfig(dir) {
  writeFileSync(
    join(dir, 'coord.config.json'),
    JSON.stringify({ planCategories: { evidenceGated: VETAPP_PLAN_CATEGORIES.evidenceGated } }),
  );
}

// plan 6860: the epic-key switch (coord.config.json `requireEpicKey`), written into the checkout's
// working tree where the CLI's own config read finds it.
function writeEpicKeySwitchConfig(dir, on) {
  writeFileSync(join(dir, 'coord.config.json'), JSON.stringify({ requireEpicKey: on }));
}

const DEFAULT_SEG = '';

// --- real-git: nextIdFromRepo reads the actual tree --------------------------

function makeCheckout() {
  const remote = mkdtempSync(join(tmpdir(), 'nextid-remote-'));
  execFileSync('git', ['init', '--bare', '-q', remote]);
  const seed = mkdtempSync(join(tmpdir(), 'nextid-seed-'));
  const g = (...a) => execFileSync('git', ['-C', seed, ...a], { encoding: 'utf8' });
  execFileSync('git', ['clone', '-q', remote, seed]);
  g('config', 'user.email', 't@t.t');
  g('config', 'user.name', 'T');
  g('checkout', '-q', '-b', 'master');
  mkdirSync(join(seed, 'docs', 'superpowers', 'plans', 'ready'), { recursive: true });
  mkdirSync(join(seed, 'docs', 'superpowers', 'plans', 'archive'), { recursive: true });
  writeFileSync(
    join(seed, 'docs', 'superpowers', 'plans', 'archive', '229-Other-old.md'),
    '# old\n',
  );
  writeFileSync(
    join(seed, 'docs', 'INDEX.md'),
    [
      '# Plans index',
      '',
      '## Active / open',
      '',
      '## Archive',
      '',
      'Moved to `docs/superpowers/plans/archive/` on 2026-01-01:',
      '- `229-Other-old.md` — shipped',
      '',
    ].join('\n'),
  );
  g('add', '-A');
  g('commit', '-qm', 'seed');
  g('push', '-q', '-u', 'origin', 'master');
  return {
    remote,
    seed,
    g,
    cleanup: () => [remote, seed].forEach((d) => rmSync(d, { recursive: true, force: true })),
  };
}

// --- plan 990: the INDEX bullet is derived from the body summary (no drift) --

// ── review fix round (2943+2944, F5): `claim --ready` used to mint STRAIGHT into ready/,
// ── bypassing move-plan's evidence-floor gate entirely (that gate only runs on a move-plan
// ── invocation) — 2943's acceptance ("a Pipe/DQ/App/UI plan stamped evidence: latent cannot
// ── reach ready/") had a hole at this second ingress. `claim` now reuses the SAME shared
// ── assertEvidenceFloorOk (build-index-lib.mjs) against the same placeholder-basename shape the
// ── mint already builds.
//
// ── review fix round R2 (R5): the gate moved OUT of buildClaimOps (which has no knowledge of
// ── origin state) and into doClaim, run AFTER preflightSlugGuard's idempotent-re-claim
// ── short-circuit — mirroring the existing --ready cost-banner gate's own placement (see
// ── "claim --ready refuses a bannerless body" above). The tests below now drive the real CLI
// ── (like that cost-banner test) rather than calling buildClaimOps directly, so they exercise
// ── the ACTUAL gate location instead of a code path that no longer performs the check.

function claimVia(seed, extraArgs, rest) {
  return execFileSync(process.execPath, [CLI, 'claim', ...extraArgs, ...rest], {
    cwd: seed,
    encoding: 'utf8',
  });
}

// plan 3961 review fix (FIX 1): a repo that configures a DIFFERENT mutationBanner.flag (e.g.
// --data-write) used to make close-out.mjs's carry-forward mint THROW mid-land — its
// D.buildIndexLib.MUTATION_BANNER_FLAG constant passed the configured flag straight through to
// this CLI's parseFlags call, whose `value` list only ever declared 'seed-write'. The fix derives
// the CLI's accepted flags from the SAME config the constant reads, and accepts the configured
// flag IN ADDITION TO --seed-write (never instead of it), so a repo mid-migration between the two
// names has both accepted.
function makeMutationBannerFlagCheckout(flag) {
  const r = makeCheckout();
  writeFileSync(
    join(r.seed, 'coord.config.json'),
    JSON.stringify({
      seedLaneFile: 'backend/src/data/seed-records.json',
      handoffLayout: 'single',
      mutationBanner: { flag },
    }),
  );
  r.g('add', '-A');
  r.g('commit', '-qm', 'configure a non-default mutationBanner.flag');
  r.g('push', '-q', 'origin', 'master');
  return r;
}

export {
  mkdtempSync,
  CLI,
  sw,
  VETAPP_PLAN_CATEGORIES,
  writeVetappCategoryConfig,
  writeVetappEvidenceGateConfig,
  writeEpicKeySwitchConfig,
  DEFAULT_SEG,
  makeCheckout,
  claimVia,
  makeMutationBannerFlagCheckout,
};
