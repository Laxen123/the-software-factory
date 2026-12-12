// Plan 5687: shared fixtures for drain-run.test.mjs and its slow sibling.
import { readFileSync as _readFileSync } from 'node:fs';
import {
  runDrain as runStoredDrain,
  classifyPlanSpend as classifyStoredPlanSpend,
} from '../coord/drain-run.mjs';
import { MUTATION_BANNER_LABEL } from '../coord/build-index-lib.mjs';
import { isolatedRepoFactory } from './isolated-plan-repo.mjs';
// ── plan 1312 (2026-07-02 coord audit): F-003 + F-002 origin-backed fixtures ──────────────────
// F-003's regression survived the suite precisely BECAUSE every board read was DI-seamed —
// the seam hid that the DEFAULT read was MAIN's stale working-tree copy. These tests use a
// REAL bare origin + work clone and leave the read path unseamed.
// `test`/`assert` come from this file's top-of-file imports; only the fixture deps are new.
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
// `pathToFileURL` is already imported at the top of this file (see its note there).
import { fileURLToPath } from 'node:url';
// plan 5400 Phase 2: syncIndexOnMaster (and its plan-4237 replay-guard / plan-4249 push-verify
// tests) is gone — a drain move publishes only the plan paths, tested above.
import { trackedMkdtempSync } from './tracked-tmpdir.mjs';

// plan 3958: MUTATION_BANNER_LABEL self-resolves to 'SEED-WRITE' in vetapp's real checkout and
// the public coord-kit's neutral 'DATA-WRITE' default in the built kit — every fixture below that
// a parser/anchor under test actually READS (not a test title or a comment) must use it instead
// of the literal 'SEED-WRITE' text, or it silently stops matching in the kit.
const sw = (s) => s.replaceAll('SEED-WRITE', MUTATION_BANNER_LABEL);

const plan = {
  slug: '203-UI-x',
  path: 'docs/superpowers/plans/ready/203-UI-x.md',
  cost: { usd: 0, unknown: false },
};

// Loop fixtures supply their oracle and worker outcomes. Claim publication is exercised
// separately with real repositories below, so it must never probe these fake main paths.
const runDrain = (options) =>
  runStoredDrain({
    claim: () => {},
    parkCostPause: () => {},
    classifySpend: (plan) => classifyPlanSpend(options.mainDir, plan.path),
    ...options,
  });

const P = (slug, cost = { usd: 0, unknown: false }) => ({
  slug,
  path: `docs/superpowers/plans/ready/${slug}.md`,
  cost,
});

function scriptedOracle(plans) {
  let i = 0;
  return () => (i < plans.length ? { next: plans[i++] } : { reason: 'empty' });
}

const ok =
  (extra = {}) =>
  async (p) => ({
    result: { status: 'completed', slug: p.slug, ...extra },
    spendUsd: extra.spendUsd ?? 0,
  });

// plan 3960 cluster-2 review fix: renderCarryForwardPlanBody used to hardcode the "SEED-WRITE"
// literal even after SEED_BANNER_ANCHOR_RX (build-index-lib.mjs) was made to read
// mutationBanner.label — so a repo configuring a different label would still get an UNPARSEABLE
// stub (its own SEED_BANNER_ANCHOR_RX would never match the hardcoded old name). Proven with a
// REAL isolated repo, not this file's already-loaded (vetapp-default) module instance.
const makeCoordLabelRepo = isolatedRepoFactory({
  prefix: 'drain-label-iso',
  basename: '900-Coord-label-plan.md',
  body: '---\nsummary: plan 3960 cluster-2 label fixture\n---\n\n# 900-Coord-label-plan\n',
});

const boardWith = (slug, planClaim, state = '⏸ PAUSED') =>
  [
    'intro narration',
    '<!-- BOARD-START -->',
    '',
    '| Worktree | Branch tip | State | Plan / claim | Last touched | Resume |',
    '| --- | --- | --- | --- | --- | --- |',
    `| ${slug} | \`abc1234\` | ${state} | ${planClaim} | 2026-06-07 | resume |`,
    '<!-- BOARD-END -->',
    '',
  ].join('\n');

// NOTE: near-twin of coord-git.test.mjs makeBareOrigin / heal-main.test.mjs makeRepo, kept
// local on purpose — each suite seeds slightly different repo shapes and none exports its
// fixture; unifying them is a test-only refactor with real fixture-drift risk across 200+
// tests (reviewed and consciously skipped, plan 1312).
function makeCoordRepo(files) {
  const root = mkdtempSync(join(tmpdir(), 'drain-1312-'));
  const origin = join(root, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'master', origin]);
  const dir = join(root, 'work');
  execFileSync('git', ['clone', '-q', '-c', 'core.autocrlf=false', origin, dir]);
  const g = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
  g('config', 'user.email', 't@t.t');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), content);
  }
  g('add', '-A');
  g('commit', '-qm', 'base');
  g('push', '-q', 'origin', 'master');
  return {
    root,
    dir,
    origin,
    g,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

// claimPlan's scriptsDir is only reached by the post-move board repath, which neither test
// below gets to; the real path keeps the argument honest anyway.
const SCRIPTS_DIR_FOR_TEST = dirname(
  fileURLToPath(new URL('../coord/drain-run.test.mjs', import.meta.url).href),
);

const mkdtempSync = trackedMkdtempSync();

// Explicit disk fixture input: production reads the authoritative plan snapshot.
const classifyPlanSpend = (dir, rel) =>
  classifyStoredPlanSpend(dir, rel, { io: { read: (p) => _readFileSync(join(dir, p), 'utf8') } });

export {
  sw,
  plan,
  runDrain,
  P,
  scriptedOracle,
  ok,
  makeCoordLabelRepo,
  boardWith,
  makeCoordRepo,
  SCRIPTS_DIR_FOR_TEST,
  mkdtempSync,
  classifyPlanSpend,
};
