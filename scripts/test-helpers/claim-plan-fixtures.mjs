// Plan 5687: shared fixtures for claim-plan.test.mjs and its slow sibling.
import { execFileSync } from 'node:child_process';
import { scrubGitRepoSelectors } from '../coord/child-env.mjs';
scrubGitRepoSelectors();
import { rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { CLAIM_GLOB } from '../coord/coord-refs.mjs';
import {
  INDEX_PLANS_START,
  INDEX_PLANS_END,
  INDEX_SPECS_START,
  INDEX_SPECS_END,
  ARCHIVE_FOLDER,
} from '../coord/build-index-lib.mjs';
import { MUTATION_BANNER_LABEL } from '../coord/build-index-lib.mjs';
import { trackedMkdtempSync } from './tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();

// plan 4071 D3: GATE1_PIPELINE_FIELDS was removed from claim-plan-lib.mjs — the historical
// Gate-1 field list now lives in coord.config.json's `land.specReviewGatedFields[]`, and
// doAcquire/doAcquireBatch pass it through as `cfg.land.specReviewGatedFields` (read from
// whatever coord.config.json the test fixture below writes) instead of an implicit
// hardcoded literal. PIPELINE_FIELDS is a purely synthetic TEST FIXTURE constant (plan 3958:
// this module ships as-is into the public coord-kit, so a shipped core test must not pin THIS
// repo's real coord.config.json value) these Gate-2 fixtures stamp into their OWN throwaway
// coord.config.json, so none of them depend on this repo's actual config content.
const PIPELINE_FIELDS = ['acceptsAcuteCases', 'acuteCapability'];

// plan 3958: same rationale as build-index-lib.test.mjs's own `sw()` — MUTATION_BANNER_LABEL is
// the kit's neutral 'DATA-WRITE' default there, not vetapp's real 'SEED-WRITE' row, and is the
// IDENTITY function on vetapp itself (where the label really is 'SEED-WRITE').
const sw = (s) => s.replaceAll('SEED-WRITE', MUTATION_BANNER_LABEL);

// A bare "origin" + a working clone with one pushed master commit.
function makeBareOrigin() {
  const origin = mkdtempSync(join(tmpdir(), 'claim-origin-'));
  execFileSync('git', ['init', '--bare', '-q', '-b', 'master', origin]);
  const dir = mkdtempSync(join(tmpdir(), 'claim-work-'));
  const g = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
  g('init', '-q', '-b', 'master');
  g('config', 'user.email', 't@t.t');
  g('config', 'user.name', 'T');
  g('config', 'commit.gpgsign', 'false');
  g('remote', 'add', 'origin', origin);
  writeFileSync(join(dir, 'f.txt'), 'one\n');
  g('add', 'f.txt');
  g('commit', '-qm', 'init');
  g('push', '-q', 'origin', 'master');
  return {
    dir,
    origin,
    // plan 3756: sweeps BOTH claim namespaces, so a test asserting "the claim ref exists"
    // keeps meaning that regardless of which namespace the spine is writing to.
    lsClaims: () => g('ls-remote', origin, CLAIM_GLOB),
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true });
      rmSync(origin, { recursive: true, force: true });
    },
  };
}

const COORD_ID_ENV_NAMES = [
  'COORD_SESSION_ID',
  'CLAUDE_CODE_SESSION_ID',
  'CODEX_SESSION_ID',
  'CODEX_THREAD_ID',
  'GROK_SESSION_ID',
];

function withCoordIdentityEnv(values, fn) {
  const previous = Object.fromEntries(COORD_ID_ENV_NAMES.map((name) => [name, process.env[name]]));
  for (const name of COORD_ID_ENV_NAMES) delete process.env[name];
  Object.assign(process.env, values);
  try {
    return fn();
  } finally {
    for (const name of COORD_ID_ENV_NAMES) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  }
}

// ───────────────────── plan 2395: Gate-2 reads origin/master, not mainDir's stale index ──────
// Every coord writer (move-plan.mjs, next-plan-id.mjs, edit-plan.mjs, projectClaim itself)
// commits through the disposable coord-checkout and pushes straight to origin WITHOUT ever
// touching the main checkout's working tree — a `git worktree add` off the SAME shared .git
// (exactly like the real main-checkout + coord-checkout topology) reproduces that: the
// plan lands on origin/master and is visible via origin/master's object store, but `dir`'s
// own on-disk index/working tree never saw it.

// Simulate the disposable coord-checkout: a SEPARATE worktree of `dir`'s SAME shared .git
// that seeds+commits+pushes a plan straight to origin, never touching `dir`'s own working
// tree/index. Returns the coordDir path (caller owns cleanup via rmSync — the worktree admin
// data lives under `dir`'s own .git, cleaned up when `dir` itself is removed).
function seedPlanViaCoordCheckoutSim(dir, folder, basename, fmLines) {
  const coordDir = mkdtempSync(join(tmpdir(), 'claim-coord-'));
  execFileSync(
    'git',
    ['-C', dir, 'worktree', 'add', '-q', '-b', `coord-sim-${basename}`, coordDir, 'master'],
    {
      encoding: 'utf8',
    },
  );
  seedPlan(coordDir, folder, basename, fmLines);
  execFileSync('git', ['-C', coordDir, 'commit', '-qm', `seed ${basename}`], { encoding: 'utf8' });
  execFileSync('git', ['-C', coordDir, 'push', '-q', 'origin', `coord-sim-${basename}:master`], {
    encoding: 'utf8',
  });
  return coordDir;
}

// --- plan 446: activePathFor resolves ready/ + waiting-*/ (resume support) ----

// Track a plan file at docs/superpowers/plans/<folder>/<basename> in `dir`'s index
// so `git ls-files` (which activePathFor reads) sees it. Returns the forward-slash
// rel path (git's output form) for direct assertion. Optional `fmLines` prepends a
// frontmatter block (the plan-1627 execModel tests need stage/specReview/execModel
// to clear Gate 2; hoisting lets earlier tests call this).
function seedPlan(dir, folder, basename, fmLines) {
  const rel = `docs/superpowers/plans/${folder}/${basename}`;
  const abs = join(dir, ...rel.split('/'));
  mkdirSync(dirname(abs), { recursive: true });
  const body = fmLines
    ? ['---', ...fmLines, '---', '', `# ${basename}`, ''].join('\n')
    : `# ${basename}\n\n**Status:** READY\n`;
  writeFileSync(abs, body);
  execFileSync('git', ['-C', dir, 'add', '--', rel], { encoding: 'utf8' });
  return rel;
}

// ───────────────────── plan 868: no residue survives a failed acquire ─────────
// Reproduces the session-818 incident: a foreign uncommitted edit in the SHARED main
// checkout blocked the projection AFTER move-plan had pushed, stranding a half-claim and
// wedging every parallel session's coordWrite. The fix: a pre-move dirt guard + a
// rollback that leaves NO orphaned plan-body dirt / committed half-claim.

// A bare origin + a working clone with a committed ready/ (or in-progress/) plan whose
// basename carries an UPPERCASE category tag (so the board "Plan / claim" cell passes the
// board lint) and a real **Status:** line (so flipStatusToInProgress / the revert round-trip).
function makeRepoWithPlan({
  folder = 'ready',
  basename = '050-Infra-foo.md',
  foreign = false,
  full = false,
  // plan 1427 Gate 2: override the default `full` frontmatter/body wholesale — used by
  // the stub-claim-gate tests, which need a `stage`/`specReview` combination the
  // default `full` block (always stage:specced + a real specReview sha) can't express.
  frontmatterLines = null,
  bodyExtra = '',
  // plan 1427 Gate 2: force seedLane ON (coord.config.json's derived seedLane is
  // false with no config file at all) so a test can exercise the 🟥/🟩 SEED-WRITE
  // banner distinction without needing the whole `full` board/INDEX scaffold.
  seedLane = false,
} = {}) {
  const origin = mkdtempSync(join(tmpdir(), 'claim-resid-origin-'));
  execFileSync('git', ['init', '--bare', '-q', '-b', 'master', origin]);
  const dir = mkdtempSync(join(tmpdir(), 'claim-resid-work-'));
  const g = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
  g('init', '-q', '-b', 'master');
  g('config', 'user.email', 't@t.t');
  g('config', 'user.name', 'T');
  g('config', 'commit.gpgsign', 'false');
  g('config', 'core.autocrlf', 'false');
  g('remote', 'add', 'origin', origin);
  const planRel = `docs/superpowers/plans/${folder}/${basename}`;
  const planAbs = join(dir, ...planRel.split('/'));
  mkdirSync(dirname(planAbs), { recursive: true });
  writeFileSync(
    planAbs,
    [
      // plan 989: `full` repos give the plan a summary frontmatter so the regenerated INDEX bullet
      // has a blurb (the atomic projection regenerates the whole plans block from frontmatter).
      // plan 1427 Gate 2: also stamp a specReview sha so these projection-mechanics tests (not
      // about the stub-claim gate) pass it without needing --stub-ok. `frontmatterLines`
      // overrides this wholesale for the Gate-2 tests below.
      ...(frontmatterLines
        ? ['---', ...frontmatterLines, '---', '']
        : full
          ? ['---', 'summary: "Foo plan"', 'stage: specced', 'specReview: abc1234', '---', '']
          : []),
      '# ' + basename,
      '',
      '**Status:** 📋 READY — opened 2026-06-20.',
      '',
      'Body.',
      bodyExtra,
      '',
    ].join('\n'),
  );
  if (foreign) writeFileSync(join(dir, 'foreign.md'), 'original\n');
  if (seedLane && !full) {
    writeFileSync(
      join(dir, 'coord.config.json'),
      JSON.stringify({
        seedShardDir: 'backend/src/data/seed',
        // plan 4071 D3: doAcquire's checkStubClaimGate call takes cfg.land.specReviewGatedFields
        // rather than an implicit literal, so a Gate-1 fixture must stamp this itself.
        land: { specReviewGatedFields: PIPELINE_FIELDS },
      }),
    );
  }
  if (full) {
    // plan 989: a production-faithful repo so the ATOMIC projection (flip + mv + INDEX + board +
    // session entry, ONE commit) has everything it touches: a sessions-layout coord.config, an
    // INDEX with the splice sentinels, a board with the row sentinels, and the sessions dir.
    writeFileSync(
      join(dir, 'coord.config.json'),
      JSON.stringify({ handoffDir: 'docs/handoff', handoffLayout: 'sessions' }),
    );
    writeFileSync(
      join(dir, 'docs', 'INDEX.md'),
      [
        '# Index',
        '',
        INDEX_SPECS_START,
        '',
        INDEX_SPECS_END,
        '',
        '## Plans',
        '',
        INDEX_PLANS_START,
        '',
        INDEX_PLANS_END,
        '',
      ].join('\n'),
    );
    const boardAbs = join(dir, 'docs', 'handoff', 'board.md');
    mkdirSync(dirname(boardAbs), { recursive: true });
    writeFileSync(
      boardAbs,
      [
        '# Board',
        '<!-- BOARD-START -->',
        '| Worktree | Branch tip | State | Plan / claim | Last touched | Resume |',
        '|---|---|---|---|---|---|',
        '<!-- BOARD-END -->',
        '',
      ].join('\n'),
    );
    mkdirSync(join(dir, 'docs', 'handoff', 'sessions'), { recursive: true });
    writeFileSync(join(dir, 'docs', 'handoff', 'sessions', '.gitkeep'), '');
  }
  g('add', '-A');
  g('commit', '-qm', 'seed plan');
  g('push', '-q', 'origin', 'master');
  return {
    dir,
    g,
    planRel,
    planAbs,
    // plan 4087 T4-A: the bare origin path, for tests that need to install a pre-receive
    // hook on it (a rejected-push fixture) — not previously exposed here.
    origin,
    // plan 3756: sweeps BOTH claim namespaces, so a test asserting "the claim ref exists"
    // keeps meaning that regardless of which namespace the spine is writing to.
    lsClaims: () => g('ls-remote', origin, CLAIM_GLOB),
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true });
      rmSync(origin, { recursive: true, force: true });
    },
  };
}

// ───────── plan 2394: which same-plan-id rows a takeover may retire ─────────
// A second row for one plan id is not always stale. The spec-pass ruled option 1: spare rows
// carrying the `batch=` marker. The 🟢 LANDING carve-out is the same fail-safe applied to the
// other class of provably-live row (that row IS the cross-session land mutex).

// Board rows for plan 050 in the shapes classifyTakeoverRows must tell apart.
const ROW_2394 = {
  dead: '| 050-Infra-foo-oldslug | `PENDING` | 🔄 ACTIVE | `in-progress/050-Infra-foo.md` · session 1 · host=`DEAD` · 🟩 | 2026-07-24 02:30 | — |',
  batch:
    '| 050-Infra-foo-member | `PENDING` | 🔄 ACTIVE | `in-progress/050-Infra-foo.md` · session 2 · host=`H` · 🟩 · batch=`batch-2026-07-25-coord` | 2026-07-25 09:00 | — |',
  landing:
    '| 050-Infra-foo-landing | `abc1234` | 🟢 LANDING | `in-progress/050-Infra-foo.md` · session 3 · host=`H` · 🟩 | 2026-07-25 09:00 | — |',
  other:
    '| 999-Other-unrelated | `PENDING` | 🔄 ACTIVE | `in-progress/999-Other-unrelated.md` · session 4 · host=`H` · 🟩 | 2026-07-25 09:00 | — |',
};

// --- plan 2459 Task 2: runnable-batch hold gate (single-plan claim path) -----

// plan 4246 review fix (b35525): the solo gate reads the roster at the ORIGIN commit it resolved
// the plan against, so the fixture commits and pushes batch.md unless told not to (`push: false`
// leaves it on local disk only — the stale-local-roster cases below).
function writeBatchMdFixture(
  dir,
  slug,
  { members, gate = null, status = 'proposed', push = true },
) {
  const rel = `docs/superpowers/batches/${slug}/batch.md`;
  const abs = join(dir, ...rel.split('/'));
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(
    abs,
    [
      '---',
      `slug: ${slug}`,
      'lane: 🟩',
      `members: [${members.join(', ')}]`,
      `gate: ${gate == null ? 'null' : gate}`,
      `status: ${status}`,
      '---',
      '',
      `# ${slug}`,
      '',
      'Test batch.',
      '',
    ].join('\n'),
  );
  if (!push) return;
  const g = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
  g('add', '--', rel);
  g('commit', '-qm', `batch ${slug}`, '--', rel);
  g('push', '-q', 'origin', 'master');
}

// --- plan 4246: an ARCHIVED co-member dissolves the hold at the claim gate too ------------
// The gate must answer exactly as queue-drain does (batch-paths.mjs's batchLiveness): a batch
// left with fewer than two live members holds nothing, a batch with ≥2 live members still holds
// them, and a co-member that is merely parked (waiting-*) — not archived — changes nothing.
// The gate reads archive membership at the ORIGIN commit it resolved the plan against (review
// finding 47956f), so the fixture PUSHES the archived file unless told not to.
function writeArchivedPlanFixture(r, basename, { push = true } = {}) {
  const rel = `docs/superpowers/plans/${ARCHIVE_FOLDER}/${basename}`;
  const abs = join(r.dir, ...rel.split('/'));
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, '# landed\n\n**Status:** ✅ COMPLETED — test.\n');
  if (!push) return;
  r.g('add', '--', rel);
  r.g('commit', '-qm', `archive ${basename}`, '--', rel);
  r.g('push', '-q', 'origin', 'master');
}

// ───────────────────── plan 1364 Ship 1: batch claim (2-8 plans, one worktree) ─────
// A production-faithful repo (coord.config.json with a seed lane so the SEED-WRITE
// homogeneity gate is live, docs/INDEX.md with the splice sentinels, a board with the
// row sentinels, and the sessions dir) carrying N ready/ plans, each with
// stage/execModel frontmatter and a SEED-WRITE banner — everything doAcquireBatch's
// eligibility gate and projectBatchClaim's projection touch.
function makeRepoWithPlans(planSpecs) {
  const origin = mkdtempSync(join(tmpdir(), 'batch-origin-'));
  execFileSync('git', ['init', '--bare', '-q', '-b', 'master', origin]);
  const dir = mkdtempSync(join(tmpdir(), 'batch-work-'));
  const g = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
  g('init', '-q', '-b', 'master');
  g('config', 'user.email', 't@t.t');
  g('config', 'user.name', 'T');
  g('config', 'commit.gpgsign', 'false');
  g('config', 'core.autocrlf', 'false');
  g('remote', 'add', 'origin', origin);

  for (const spec of planSpecs) {
    const {
      folder = 'ready',
      basename,
      stage = 'specced',
      execModel = 'claude',
      spendClass = null,
      seedWrite = 'NO',
      // plan 2426: a Blocked-by line to gate on, and an archive/ ✅ COMPLETED stamp so a
      // blocker can be made genuinely SHIPPED (archive presence alone never clears one).
      bodyExtra = '',
      status = '**Status:** 📋 READY — opened 2026-07-01.',
    } = spec;
    const planRel = `docs/superpowers/plans/${folder}/${basename}`;
    const planAbs = join(dir, ...planRel.split('/'));
    mkdirSync(dirname(planAbs), { recursive: true });
    writeFileSync(
      planAbs,
      [
        '---',
        `summary: "${basename} summary"`,
        `stage: ${stage}`,
        `execModel: ${execModel}`,
        ...(spendClass ? [`spendClass: ${spendClass}`] : []),
        '---',
        '',
        `# ${basename}`,
        '',
        `> ${seedWrite === 'YES' ? '🟥' : '🟩'} **${MUTATION_BANNER_LABEL}: ${seedWrite}** — desc.`,
        '',
        status,
        '',
        bodyExtra,
        '',
        'Body.',
        '',
      ].join('\n'),
    );
  }
  writeFileSync(
    join(dir, 'coord.config.json'),
    JSON.stringify({
      handoffDir: 'docs/handoff',
      handoffLayout: 'sessions',
      seedShardDir: 'backend/src/data/seed',
    }),
  );
  writeFileSync(
    join(dir, 'docs', 'INDEX.md'),
    [
      '# Index',
      '',
      INDEX_SPECS_START,
      '',
      INDEX_SPECS_END,
      '',
      '## Plans',
      '',
      INDEX_PLANS_START,
      '',
      INDEX_PLANS_END,
      '',
    ].join('\n'),
  );
  const boardAbs = join(dir, 'docs', 'handoff', 'board.md');
  mkdirSync(dirname(boardAbs), { recursive: true });
  writeFileSync(
    boardAbs,
    [
      '# Board',
      '<!-- BOARD-START -->',
      '| Worktree | Branch tip | State | Plan / claim | Last touched | Resume |',
      '|---|---|---|---|---|---|',
      '<!-- BOARD-END -->',
      '',
    ].join('\n'),
  );
  mkdirSync(join(dir, 'docs', 'handoff', 'sessions'), { recursive: true });
  writeFileSync(join(dir, 'docs', 'handoff', 'sessions', '.gitkeep'), '');
  g('add', '-A');
  g('commit', '-qm', 'seed plans');
  g('push', '-q', 'origin', 'master');
  return {
    dir,
    g,
    origin,
    // plan 3756: sweeps BOTH claim namespaces, so a test asserting "the claim ref exists"
    // keeps meaning that regardless of which namespace the spine is writing to.
    lsClaims: () => g('ls-remote', origin, CLAIM_GLOB),
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true });
      rmSync(origin, { recursive: true, force: true });
    },
  };
}

// Simulate a SINGLE disposable coord-checkout commit that pushes an updated
// coord.config.json AND N target plan files straight to origin/master, never touching
// `dir`'s own working tree/index — the batch-shaped generalization of
// pushConfigAndPlanViaCoordCheckoutSim above (plan 2536: doAcquireBatch's own twin of the
// plan-2502 single-plan staleness scenario, but with N members instead of one).
function pushConfigAndPlansViaCoordCheckoutSim(dir, configObj, plans) {
  const coordDir = mkdtempSync(join(tmpdir(), 'claim-coord-batch-cfg-'));
  execFileSync(
    'git',
    ['-C', dir, 'worktree', 'add', '-q', '-b', `coord-sim-batch-${Date.now()}`, coordDir, 'master'],
    { encoding: 'utf8' },
  );
  writeFileSync(join(coordDir, 'coord.config.json'), JSON.stringify(configObj));
  for (const { folder, basename, bodyText } of plans) {
    const rel = `docs/superpowers/plans/${folder}/${basename}`;
    const abs = join(coordDir, ...rel.split('/'));
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, bodyText);
  }
  execFileSync('git', ['-C', coordDir, 'add', '-A'], { encoding: 'utf8' });
  execFileSync('git', ['-C', coordDir, 'commit', '-qm', `seed batch members + coord.config.json`], {
    encoding: 'utf8',
  });
  const branch = execFileSync('git', ['-C', coordDir, 'rev-parse', '--abbrev-ref', 'HEAD'], {
    encoding: 'utf8',
  }).trim();
  execFileSync('git', ['-C', coordDir, 'push', '-q', 'origin', `${branch}:master`], {
    encoding: 'utf8',
  });
  return coordDir;
}

export {
  mkdtempSync,
  PIPELINE_FIELDS,
  sw,
  makeBareOrigin,
  COORD_ID_ENV_NAMES,
  withCoordIdentityEnv,
  seedPlanViaCoordCheckoutSim,
  seedPlan,
  makeRepoWithPlan,
  ROW_2394,
  writeBatchMdFixture,
  writeArchivedPlanFixture,
  makeRepoWithPlans,
  pushConfigAndPlansViaCoordCheckoutSim,
};
