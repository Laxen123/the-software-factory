import { scrubGitRepoSelectors } from './child-env.mjs';
// scripts/claim-plan.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { rmSync, writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  acquireRef,
  readHolder,
  releaseOwnClaimRef,
  heldClaimsMap,
  planStatus,
  mintSessionNumber,
  mirrorLegacyCounter,
  doAcquire,
  doAcquireBatch,
  doDerail,
  projectClaim,
  projectDerail,
  activePathFor,
  writeSessionEntryExclusive,
  classifyTakeoverRows,
  classifyTakeoverRowsLines,
  takeoverSupersededResume,
  freshenOriginOnce,
  gcProbeRefs,
  gcReleasedClaimRefs,
  rebindWorktreeOwnerOnTakeover,
  claimDoctrineNotice,
  claimCloudNotice,
} from './claim-plan.mjs';
import { refForPlan, buildClaimMessage } from './claim-plan-lib.mjs';
import {
  claimRef,
  legacyClaimRef,
  coordRef,
  legacyCoordRef,
  PROBE_GLOB,
  buildTombstoneMessage,
} from './coord-refs.mjs';
import { splitBoard } from './board-lib.mjs';
import { releaseClaim } from './release-claim.mjs';
import { ioFromDir } from './tree-io.mjs';
import { git } from './coord-git.mjs';
import { seedPlanStore } from '../test-helpers/isolated-plan-repo.mjs';
// front-door-ok: fixture activation uses the documented public import
import { importPlanStore, planStoreWrite } from './plan-store-ref.mjs';

import {
  mkdtempSync,
  PIPELINE_FIELDS,
  sw,
  makeBareOrigin,
  withCoordIdentityEnv,
  seedPlanViaCoordCheckoutSim,
  seedPlan,
  makeRepoWithPlan,
  ROW_2394,
  writeBatchMdFixture,
  writeArchivedPlanFixture,
  makeRepoWithPlans,
  pushConfigAndPlansViaCoordCheckoutSim,
} from '../test-helpers/claim-plan-fixtures.mjs';

scrubGitRepoSelectors();

for (const name of [
  'COORD_SESSION_ID',
  'CLAUDE_CODE_SESSION_ID',
  'CODEX_SESSION_ID',
  'CODEX_THREAD_ID',
  'GROK_SESSION_ID',
])
  delete process.env[name];

// plan 338: git exports GIT_DIR / GIT_WORK_TREE / … into hook + test subprocesses,
// which OVERRIDE the `git -C <tmpdir>` repo selection and redirect these temp-repo
// ops onto the REAL repo. Clear them so every git call honours -C <tmpdir>.
for (const k of [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
])
  delete process.env[k];

test('codex parity identity: derail rejects conflicts before any projection, including force', () => {
  withCoordIdentityEnv(
    { CLAUDE_CODE_SESSION_ID: 'claude-owner', CODEX_THREAD_ID: 'codex-owner' },
    () => {
      for (const force of [false, true]) {
        const calls = [];
        assert.throws(
          () =>
            doDerail(
              '/unused',
              '3753',
              { force },
              {
                projectDerail: () => {
                  calls.push('project');
                  return { changed: true };
                },
                releaseClaim: () => {
                  calls.push('release');
                  return { released: true };
                },
              },
            ),
          /Ambiguous coordination identity/,
        );
        assert.deepEqual(calls, []);
      }
    },
  );
});

test('acquireRef: first acquire of a plan creates the ref and wins', () => {
  const { dir, lsClaims, cleanup } = makeBareOrigin();
  try {
    const r = acquireRef(dir, {
      planId: '365',
      message: 'claim plan=365\nsession=A\nhost=H\niso=I\n',
    });
    assert.equal(r.won, true);
    assert.match(lsClaims(), new RegExp(claimRef('365').replace(/[/]/g, '\\/')));
  } finally {
    cleanup();
  }
});

test('plan 3756: releasing a claim a rival already re-acquired is REFUSED, not clobbered', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    const first = acquireRef(dir, {
      planId: '365',
      message: 'claim plan=365\nsession=A\niso=I1\n',
    });
    releaseOwnClaimRef(dir, '365', first.sha, { reason: 'landed' });
    const rival = acquireRef(dir, {
      planId: '365',
      message: 'claim plan=365\nsession=RIVAL\niso=I2\n',
    });
    assert.equal(rival.won, true);

    // Our stale rollback, pinned to the claim commit WE pushed. The tip has moved past it,
    // so the append is no longer a fast-forward and origin rejects it — the same protection
    // --force-with-lease gave the old delete.
    assert.equal(releaseOwnClaimRef(dir, '365', first.sha, { reason: 'stale rollback' }), false);
    assert.match(readHolder(dir, '365').body, /session=RIVAL/, "the rival's claim survived");
  } finally {
    cleanup();
  }
});

test('plan 3756: a LEGACY claim blocks a new-namespace acquire (plan 5364: but no reader sees it as held)', () => {
  // A session running pre-flip code holds refs/claims/<id> and cannot see the branch-shaped ref
  // at all, so acquireRef still yields to it rather than both believing they hold the plan.
  // Plan 5364 retired the legacy READERS (origin holds none): readHolder no longer answers for it.
  const { dir, cleanup } = makeBareOrigin();
  try {
    const tree = execFileSync('git', ['-C', dir, 'mktree'], { input: '', encoding: 'utf8' }).trim();
    const legacySha = execFileSync(
      'git',
      ['-C', dir, 'commit-tree', tree, '-m', 'claim plan=365\nsession=OLD\niso=I0\n'],
      { encoding: 'utf8' },
    ).trim();
    execFileSync('git', ['-C', dir, 'push', 'origin', `${legacySha}:${legacyClaimRef('365')}`], {
      encoding: 'utf8',
    });

    assert.equal(readHolder(dir, '365'), null, 'the legacy namespace is no longer a read path');

    const mine = acquireRef(dir, {
      planId: '365',
      message: 'claim plan=365\nsession=NEW\niso=I1\n',
    });
    assert.equal(mine.won, false, 'must not win over a live legacy claim');
    assert.equal(mine.lost, true);
    // and having yielded, it left no live claim of its own behind
    assert.equal(readHolder(dir, '365'), null);
  } finally {
    cleanup();
  }
});

test('plan 3756: heldClaimsMap reports live claims and hides released ones', () => {
  // The sweep readers (reconcile-board, the boards, wake-stalls) cannot use ls-remote alone
  // any more: it reports names and shas, and a tombstoned ref looks exactly like a live one.
  // This is the seam that resolves the tips for them.
  const { dir, cleanup } = makeBareOrigin();
  try {
    const a = acquireRef(dir, { planId: '365', message: 'claim plan=365\nsession=A\niso=I1\n' });
    acquireRef(dir, { planId: '366', message: 'claim plan=366\nsession=B\niso=I2\n' });

    let map = heldClaimsMap(dir);
    assert.deepEqual(Object.keys(map).sort(), ['365', '366']);
    assert.equal(map['365'].ref, claimRef('365'));

    releaseOwnClaimRef(dir, '365', a.sha, { reason: 'landed' });
    map = heldClaimsMap(dir);
    assert.deepEqual(Object.keys(map), ['366'], 'a released claim must drop out of the sweep');
  } finally {
    cleanup();
  }
});

test('plan 3756: heldClaimsMap THROWS on an unreadable origin — it never fails open', () => {
  // The direction matters more than the message. Every caller reads a missing id as "this plan
  // is free", so returning a partial or empty map on a failed read would let a drain take a
  // held plan, or invite an operator to delete a claimed branch. An error is the safe answer.
  const boom = () => {
    throw new Error('origin unreachable');
  };
  assert.throws(() => heldClaimsMap('/fake', { _git: boom }), /could not read the claim namespace/);
});

test('plan 6083: heldClaimsMap retries a sibling sweep racing its snapshot refs', () => {
  // Two sessions sweeping at once write the same local snapshot refs; git fails one fetch with
  // `incorrect old value provided`. That is contention, so the sweep retries instead of ending
  // the caller (a move-plan died on exactly this, 2026-11-13).
  const { dir, cleanup } = makeBareOrigin();
  try {
    acquireRef(dir, { planId: '367', message: 'claim plan=367\nsession=A\niso=I1\n' });
    let fetches = 0;
    const racing = (d, args, opts) => {
      if (args[0] === 'fetch' && ++fetches === 1)
        throw Object.assign(new Error('fetch failed'), {
          stderr:
            'error: fetching ref refs/remotes/claim-snapshot/367 failed: incorrect old value provided\n',
        });
      return git(d, args, opts);
    };
    const map = heldClaimsMap(dir, { _git: racing });
    assert.deepEqual(Object.keys(map), ['367']);
    assert.equal(fetches, 2, 'the raced fetch ran again');
  } finally {
    cleanup();
  }
});

test('plan 5364: heldClaimsMap no longer reads the pre-flip legacy namespace', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    const tree = execFileSync('git', ['-C', dir, 'mktree'], { input: '', encoding: 'utf8' }).trim();
    const sha = execFileSync(
      'git',
      ['-C', dir, 'commit-tree', tree, '-m', 'claim plan=369\nsession=OLD\niso=I0\n'],
      { encoding: 'utf8' },
    ).trim();
    execFileSync('git', ['-C', dir, 'push', 'origin', `${sha}:${legacyClaimRef('369')}`], {
      encoding: 'utf8',
    });
    const map = heldClaimsMap(dir);
    assert.deepEqual(Object.keys(map), []);
  } finally {
    cleanup();
  }
});

test('acquireRef: a second, different acquire of the same plan LOSES (non-ff), ref unchanged', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    const first = acquireRef(dir, {
      planId: '365',
      message: 'claim plan=365\nsession=A\niso=I1\n',
    });
    const second = acquireRef(dir, {
      planId: '365',
      message: 'claim plan=365\nsession=B\niso=I2\n',
    });
    assert.equal(first.won, true);
    assert.equal(second.won, false);
    assert.equal(second.lost, true);
    // the ref still points at the FIRST winner's sha
    const holder = readHolder(dir, '365');
    assert.match(holder.body, /session=A/);
  } finally {
    cleanup();
  }
});

test('acquireRef: two DIFFERENT plans both win (no false contention)', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    assert.equal(
      acquireRef(dir, { planId: '365', message: 'claim plan=365\nsession=A\n' }).won,
      true,
    );
    assert.equal(
      acquireRef(dir, { planId: '366', message: 'claim plan=366\nsession=B\n' }).won,
      true,
    );
  } finally {
    cleanup();
  }
});

test('readHolder: null when the plan is unheld', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    assert.equal(readHolder(dir, '999'), null);
  } finally {
    cleanup();
  }
});

// The claim-time doctrine print (claimDoctrineNotice, the text `claim-plan acquire` writes to
// stderr): current Claude and unstamped readable plans get the Claude block and dispatch
// verdict; retired stamps get no doctrine, and Sol gets its own notice.
test('claimDoctrineNotice (plan 4551): current and absent claude stamps print the claude block with the dispatch verdict line', () => {
  const dispatch = { mode: 'whole-plan-worker', reason: 'has notes, no spine' };
  for (const execModel of ['claude', null]) {
    const out = claimDoctrineNotice({ execModel, frontmatterUnreadable: false, dispatch });
    assert.match(out, /claim-plan: CLAUDE lane - the Claude-lane orchestrator doctrine applies/);
    assert.match(
      out,
      /^ {2}dispatch: whole-plan-worker — has notes, no spine$/m,
      String(execModel),
    );
    assert.match(out, /4\. Mis-spec tripwire/);
    assert.match(out, /^ {2}Under \/local-drain: hand the WHOLE plan to one helper, always;/m);
    assert.doesNotMatch(out, /set execModel sonnet|execModel FABLE/);
  }
  for (const execModel of ['sonnet', 'fable']) {
    assert.equal(claimDoctrineNotice({ execModel, frontmatterUnreadable: false, dispatch }), null);
  }
  const held = claimDoctrineNotice({
    execModel: 'claude',
    frontmatterUnreadable: false,
    dispatch: { mode: 'orchestrator-held', reason: 'names coord spine path x' },
  });
  assert.match(held, /^ {2}dispatch: orchestrator-held — names coord spine path x$/m);
});

test('claimDoctrineNotice (plan 4551): a sol plan prints the sol notice and no dispatch line', () => {
  const out = claimDoctrineNotice({
    execModel: 'sol',
    frontmatterUnreadable: false,
    dispatch: null,
  });
  assert.match(out, /claim-plan: execModel SOL/);
  assert.match(out, /^ {2}Under \/local-drain: hand the WHOLE plan to one helper, always;/m);
  assert.doesNotMatch(out, /dispatch: /);
});

test('claimDoctrineNotice (plan 4551): an UNREADABLE frontmatter never reads as the claude lane — it prints the NOTE (projected) or nothing', () => {
  const note = claimDoctrineNotice({
    execModel: null,
    frontmatterUnreadable: true,
    projected: true,
  });
  assert.match(note, /claim-plan: NOTE - the plan frontmatter could not be read/);
  assert.match(note, /every claude \/ sol plan/);
  assert.doesNotMatch(note, /CLAUDE lane/);
  assert.equal(
    claimDoctrineNotice({ execModel: null, frontmatterUnreadable: true, projected: false }),
    null,
  );
  assert.equal(
    claimDoctrineNotice({ execModel: 'opus', frontmatterUnreadable: false }),
    null,
    'an unrecognized execModel degrades to no notice, never a crash',
  );
});

test('plan 2395: Gate-2 stub refusal FIRES for a stage:stub plan in that same stale-index state', () => {
  const { dir, cleanup } = makeBareOrigin();
  let coordDir;
  try {
    // stage: stub, no specReview — Gate 2 must refuse, and it can only refuse if the
    // read actually resolves the plan despite dir's stale index.
    coordDir = seedPlanViaCoordCheckoutSim(dir, 'ready', '471-Infra-stale-stub.md', [
      'summary: "x"',
      'stage: stub',
    ]);

    assert.throws(() => activePathFor(ioFromDir(dir), '471'), /no claimable plan file/);
    assert.throws(
      () =>
        doAcquire(dir, '471-Infra-stale-stub', {
          slug: '471-Infra-stale-stub',
          'lock-only': true,
        }),
      /no specReview/,
    );
  } finally {
    if (coordDir) rmSync(coordDir, { recursive: true, force: true });
    cleanup();
  }
});

// Simulate a SINGLE disposable coord-checkout commit that pushes BOTH an updated
// coord.config.json AND the target plan file straight to origin/master, never touching
// `dir`'s own working tree/index — the shape a sibling coord write takes in production
// (plan 2502: coord.config.json is an ordinary tracked file, so any coord-checkout commit
// touching it lands on origin exactly like a plan-body edit does).
// Thin single-plan wrapper over the batch-plural pushConfigAndPlansViaCoordCheckoutSim
// (~line 2463, defined below — function declarations hoist) — plan 2561: the two duplicated
// the same worktree/commit/push plumbing; the plural form already handles a one-element list.
function pushConfigAndPlanViaCoordCheckoutSim(dir, configObj, folder, basename, bodyText) {
  return pushConfigAndPlansViaCoordCheckoutSim(dir, configObj, [{ folder, basename, bodyText }]);
}

test('plan 2502: Gate-2 seedLane read is pinned to the SAME origin/master sha as the plan-file read', () => {
  const { dir, cleanup } = makeBareOrigin();
  let coordDir;
  try {
    // `dir`'s own on-disk tree has NO coord.config.json (never fetched) — under the plan-2502
    // bug, loadCoordConfig(dir) would read that absence as seedLane=false, forcing readSeedMarker
    // to 🟩 regardless of the banner below, and letting the exempt-mechanical claim PASS.
    assert.equal(existsSync(join(dir, 'coord.config.json')), false);

    // A sibling coord write flips seedLane ON and stamps the plan's 🟥 banner in the SAME
    // commit, straight on origin/master — `dir`'s own working tree never sees either.
    coordDir = pushConfigAndPlanViaCoordCheckoutSim(
      dir,
      { seedShardDir: 'backend/src/data/seed', land: { specReviewGatedFields: PIPELINE_FIELDS } },
      'ready',
      '473-Infra-stale-config.md',
      [
        '---',
        'summary: "x"',
        'stage: stub',
        'specReview: exempt-mechanical',
        '---',
        '',
        '# 473-Infra-stale-config.md',
        '',
        sw('> 🟥 **SEED-WRITE: YES** — flips acceptsAcuteCases.'),
        '',
        'Demotes acceptsAcuteCases on rec-1097.',
        '',
      ].join('\n'),
    );

    // `dir`'s own working tree still has no coord.config.json at all — proving any refusal
    // below can only come from a FRESH origin/master read, not a locally-cached copy.
    assert.equal(existsSync(join(dir, 'coord.config.json')), false);

    assert.throws(
      () =>
        doAcquire(dir, '473-Infra-stale-config', {
          slug: '473-Infra-stale-config',
          'lock-only': true,
        }),
      /exempt-mechanical.*cannot cover/,
    );
  } finally {
    if (coordDir) rmSync(coordDir, { recursive: true, force: true });
    cleanup();
  }
});

test('doAcquire won-path: a throwing mintSessionNumber RELEASES the just-won ref (no leak)', () => {
  const { dir, lsClaims, cleanup } = makeBareOrigin();
  try {
    assert.throws(
      () =>
        doAcquire(
          dir,
          '368-x',
          { slug: '368-x', 'lock-only': true },
          {
            mintSessionNumber: () => {
              throw new Error('counter unreachable');
            },
          },
        ),
      /counter unreachable/,
    );
    // the ref must NOT be left held — a retry starts clean
    assert.doesNotMatch(lsClaims(), /refs\/claims\/368/);
  } finally {
    cleanup();
  }
});

test('doAcquire won-path: a throwing projectClaim RELEASES the just-won ref (no leak)', () => {
  const { dir, lsClaims, cleanup } = makeBareOrigin();
  try {
    assert.throws(
      () =>
        doAcquire(
          dir,
          '368-x',
          { slug: '368-x' },
          {
            mintSessionNumber: () => 1,
            projectClaim: () => {
              throw new Error('projection aborted mid-flight');
            },
          },
        ),
      /projection aborted mid-flight/,
    );
    // the ref must NOT be left held — a retry starts clean (symmetry with the
    // session-counter rollback)
    assert.doesNotMatch(lsClaims(), /refs\/claims\/368/);
  } finally {
    cleanup();
  }
});

test('plan 872: doAcquire REJECTS a bare/prefix-less slug BEFORE acquiring the ref (no leak)', () => {
  const { dir, lsClaims, cleanup } = makeBareOrigin();
  try {
    // plan 869's mistake: slug `akut-card-…` lacks the `869-` prefix. The landing spine
    // later cannot derive the plan id from it (the plan-872 post-merge crash). The guard
    // must throw, and must do so BEFORE acquireRef so a retry starts with a clean ref.
    assert.throws(
      () =>
        doAcquire(dir, '869-UI-akut-card-emergency-red-unify', {
          slug: 'akut-card-emergency-red-unify',
          'lock-only': true,
        }),
      /must begin with the plan id "869-"/,
    );
    // no ref was created — the guard ran before acquireRef
    assert.doesNotMatch(lsClaims(), /refs\/claims\/869/);
  } finally {
    cleanup();
  }
});

test('F-004 (plan 1313): doAcquire REJECTS an apostrophe in --slug BEFORE acquiring the ref (PowerShell-injection charset)', () => {
  const { dir, lsClaims, cleanup } = makeBareOrigin();
  try {
    assert.throws(
      () => doAcquire(dir, '869-UI-x', { slug: "869-UI-rec's-fix", 'lock-only': true }),
      /--slug/,
    );
    assert.doesNotMatch(lsClaims(), /refs\/claims\/869/, 'no ref leaked — the guard ran first');
  } finally {
    cleanup();
  }
});

test('F-004 (plan 1313): doAcquire REJECTS a non-ASCII/space slug too', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    assert.throws(
      () => doAcquire(dir, '869-UI-x', { slug: '869-UI-öäå plan', 'lock-only': true }),
      /--slug/,
    );
  } finally {
    cleanup();
  }
});

test('activePathFor: finds a plan in ready/', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    const rel = seedPlan(dir, 'ready', '450-Other-x.md');
    assert.equal(activePathFor(ioFromDir(dir), '450'), rel);
  } finally {
    cleanup();
  }
});

test('activePathFor: finds a plan in pending-approval/ (plan 1371 default mint target — claimable)', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    const rel = seedPlan(dir, 'pending-approval', '455-Infra-draft.md');
    assert.equal(activePathFor(ioFromDir(dir), '455'), rel);
  } finally {
    cleanup();
  }
});

// plan 1371 (D5): drafting/ is retired from the taxonomy WHOLE, so it must no longer be
// claimable — a plan somehow still sitting there (it never legitimately will again; no
// mint targets it) must NOT be picked up as if it were a normal resting state.
// --- plan 2678: category subfolders --------------------------------------------
// A git pathspec glob crosses `/` only when a `*` PRECEDES the literal, so the old
// `<folder>/<id>-*.md` pathspec matched FLAT files only: a plan clumped into a category
// subfolder was unclaimable — `acquire`/`pickup-plan` died on noClaimableFileError while
// the origin-store resolver (`git ls-tree -r` + basename match) found it fine.
test('activePathFor: finds a plan inside a category subfolder (plan 2678)', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    const rel = seedPlan(dir, 'ready/infra', '457-Infra-nested.md');
    assert.equal(activePathFor(ioFromDir(dir), '457'), rel);
  } finally {
    cleanup();
  }
});

// The basename match uses the shared idClaimPattern, so a longer id whose leading digits
// merely READ as the requested one is not a hit — the plan-1002 collision class, which
// the old `<id>-*` pathspec also happened to avoid and must keep avoiding.
test('activePathFor: an id does not match a longer id sharing its digit prefix', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    seedPlan(dir, 'ready', '4580-Infra-longer.md');
    assert.throws(() => activePathFor(ioFromDir(dir), '458'), /no claimable plan file/);
  } finally {
    cleanup();
  }
});

test('activePathFor: does NOT find a plan in drafting/ (retired by plan 1371)', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    seedPlan(dir, 'drafting', '456-Infra-orphan.md');
    assert.throws(() => activePathFor(ioFromDir(dir), '456'), /no claimable plan file/);
  } finally {
    cleanup();
  }
});

test('activePathFor: finds a plan parked in waiting-operator/ (resume support)', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    const rel = seedPlan(dir, 'waiting-operator', '451-DQ-y.md');
    assert.equal(activePathFor(ioFromDir(dir), '451'), rel);
  } finally {
    cleanup();
  }
});

test('activePathFor: ready/ wins precedence over a waiting-*/ copy of the same id', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    const readyRel = seedPlan(dir, 'ready', '452-x.md');
    seedPlan(dir, 'waiting-date', '452-x.md');
    assert.equal(activePathFor(ioFromDir(dir), '452'), readyRel);
  } finally {
    cleanup();
  }
});

test('activePathFor: a plan only in in-progress/ is NOT claimable (throws)', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    seedPlan(dir, 'in-progress', '453-x.md');
    assert.throws(() => activePathFor(ioFromDir(dir), '453'), /no claimable plan file/);
  } finally {
    cleanup();
  }
});

test('activePathFor: a plan only in archive/ is NOT claimable (throws)', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    seedPlan(dir, 'archive', '454-x.md');
    assert.throws(() => activePathFor(ioFromDir(dir), '454'), /no claimable plan file/);
  } finally {
    cleanup();
  }
});

// plan 1426: parked/ is a recognized-but-EXCLUDED status folder — a deliberate
// long-term freeze, never claimable. CLAIMABLE_FOLDERS is derived from STATUS_ORDER
// (build-index-lib.mjs), which deliberately never lists `parked`, so this is really a
// regression pin on that omission — mirrors the archive/ test above.
test('activePathFor: a plan only in parked/ is NOT claimable (throws)', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    seedPlan(dir, 'parked', '457-x.md');
    assert.throws(() => activePathFor(ioFromDir(dir), '457'), /no claimable plan file/);
  } finally {
    cleanup();
  }
});

// ───────────────────── plan 2353: `--resume` takeover resolution ─────────────
// The default in-progress/ refusal above is load-bearing (only an explicit --resume may
// take over a dead holder's plan), so these pin the OPT-IN half: resolution widens, and
// the refusal message points at the flag instead of dead-ending.

test('plan 2353: activePathFor with includeInProgress FINDS a plan only in in-progress/', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    seedPlan(dir, 'in-progress', '2353-x.md');
    assert.equal(
      activePathFor(ioFromDir(dir), '2353', { includeInProgress: true }),
      'docs/superpowers/plans/in-progress/2353-x.md',
    );
  } finally {
    cleanup();
  }
});

test('plan 2353: in-progress/ is searched LAST — a ready/ copy still wins (a resume degrades to a fresh claim)', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    seedPlan(dir, 'in-progress', '2353-x.md');
    seedPlan(dir, 'ready', '2353-x.md');
    assert.equal(
      activePathFor(ioFromDir(dir), '2353', { includeInProgress: true }),
      'docs/superpowers/plans/ready/2353-x.md',
    );
  } finally {
    cleanup();
  }
});

test('plan 2353: the default refusal POINTS AT --resume (the takeover dead-end this plan fixes)', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    seedPlan(dir, 'in-progress', '2353-x.md');
    assert.throws(() => activePathFor(ioFromDir(dir), '2353'), /acquire --resume/);
    // …and the opt-in path's own failure message must NOT dangle the flag hint at a caller
    // that already passed it.
    assert.throws(
      () => activePathFor(ioFromDir(dir), '999', { includeInProgress: true }),
      (e) => /in-progress\//.test(e.message) && !/acquire --resume/.test(e.message),
    );
  } finally {
    cleanup();
  }
});

test('activePathFor: throws for an unknown plan id', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    assert.throws(() => activePathFor(ioFromDir(dir), '999'), /no claimable plan file/);
  } finally {
    cleanup();
  }
});

test('doAcquire: an invalid --dispatch-mode throws BEFORE any ref is acquired (fail-fast)', () => {
  const r = makeRepoWithPlan({ full: true });
  try {
    assert.throws(
      () =>
        doAcquire(r.dir, '050-Infra-foo', {
          slug: '050-Infra-foo',
          host: 'H',
          'dispatch-mode': 'typo-mode',
        }),
      /invalid --dispatch-mode/,
    );
    assert.doesNotMatch(r.lsClaims(), /refs\/claims\/050/, 'no ref was left held after the throw');
  } finally {
    r.cleanup();
  }
});

// plan 2844 Task 1: `--date` used to be taken verbatim and concatenated into the
// session-entry filename — a malformed value minted a name rankSessionFiles cannot order.
test('doAcquire: a malformed --date (non-ISO shape) throws BEFORE any ref is acquired (fail-fast)', () => {
  const r = makeRepoWithPlan({ full: true });
  try {
    assert.throws(
      () =>
        doAcquire(r.dir, '050-Infra-foo', {
          slug: '050-Infra-foo',
          host: 'H',
          date: '20260804',
        }),
      /--date "20260804" must be YYYY-MM-DD/,
    );
    assert.doesNotMatch(r.lsClaims(), /refs\/claims\/050/, 'no ref was left held after the throw');
  } finally {
    r.cleanup();
  }
});

test('plan 2353: --resume + --lock-only is REFUSED before the ref is acquired (contradictory intent, no leak)', () => {
  const r = makeRepoWithPlan({ folder: 'in-progress', full: true });
  try {
    assert.throws(
      () =>
        doAcquire(r.dir, '050-Infra-foo', {
          slug: '050-Infra-foo',
          resume: true,
          'lock-only': true,
        }),
      /mutually exclusive/,
    );
    assert.doesNotMatch(r.lsClaims(), /refs\/claims\/050/, 'no ref leaked — the guard ran first');
  } finally {
    r.cleanup();
  }
});

function boardWithRows(rows) {
  return [
    '# Board',
    '<!-- BOARD-START -->',
    '| Worktree | Branch tip | State | Plan / claim | Last touched | Resume |',
    '|---|---|---|---|---|---|',
    ...rows,
    '<!-- BOARD-END -->',
    '',
  ].join('\n');
}

test('plan 2394: classifyTakeoverRows demotes a plain stale row and a legacy LANDING row, SPARES a batch member, ignores other plans', () => {
  const board = boardWithRows([ROW_2394.dead, ROW_2394.batch, ROW_2394.landing, ROW_2394.other]);
  assert.deepEqual(classifyTakeoverRows(board, { planId: '050', slug: '050-Infra-foo-newslug' }), {
    // plan 5741 task 4: a LANDING State cell no longer spares a row (a dead holder's LANDING was
    // a state on ITS claim, which ended at the takeover); only a live batch member is kept.
    demote: ['050-Infra-foo-landing', '050-Infra-foo-oldslug'],
    kept: [{ slug: '050-Infra-foo-member', reason: 'batch-member' }],
  });
});

test('plan 2394: classifyTakeoverRows never demotes OUR OWN row (it is upserted, not retired)', () => {
  const board = boardWithRows([ROW_2394.dead]);
  assert.deepEqual(classifyTakeoverRows(board, { planId: '050', slug: '050-Infra-foo-oldslug' }), {
    demote: [],
    kept: [],
  });
});

test('plan 2394: classifyTakeoverRows is fail-closed on an unparseable board (demotes nothing)', () => {
  assert.deepEqual(classifyTakeoverRows('not a board', { planId: '050', slug: 'x' }), {
    demote: [],
    kept: [],
  });
});

test('plan 2394: takeoverSupersededResume records the superseding slug and the takeover date', () => {
  assert.equal(
    takeoverSupersededResume('050-Infra-foo-newslug', '2026-07-26'),
    'superseded by `050-Infra-foo-newslug` (takeover 2026-07-26)',
  );
});

// plan 2512: classifyTakeoverRowsLines is the Lines-level core applyMutations now calls
// directly (threading the ONE line array it already split, instead of re-parsing board
// content); classifyTakeoverRows became a thin fail-closed wrapper over it. Pin that the two
// stay in lockstep on the SAME fixture the 2394 demote/spare tests above use.
test('plan 2512: classifyTakeoverRowsLines agrees with classifyTakeoverRows on the same board (content-wrapper is a pure projection)', () => {
  const board = boardWithRows([ROW_2394.dead, ROW_2394.batch, ROW_2394.landing, ROW_2394.other]);
  const viaContent = classifyTakeoverRows(board, { planId: '050', slug: '050-Infra-foo-newslug' });
  const viaLines = classifyTakeoverRowsLines(splitBoard(board).body.split('\n'), {
    planId: '050',
    slug: '050-Infra-foo-newslug',
  });
  assert.deepEqual(viaLines, viaContent);
  assert.deepEqual(viaContent, {
    // plan 5741 task 4: a LANDING State cell no longer spares a row (a dead holder's LANDING was
    // a state on ITS claim, which ended at the takeover); only a live batch member is kept.
    demote: ['050-Infra-foo-landing', '050-Infra-foo-oldslug'],
    kept: [{ slug: '050-Infra-foo-member', reason: 'batch-member' }],
  });
});

test('plan 2512: classifyTakeoverRows stays fail-closed on an unparseable board even though it now delegates to classifyTakeoverRowsLines', () => {
  assert.deepEqual(classifyTakeoverRows('not a board', { planId: '050', slug: 'x' }), {
    demote: [],
    kept: [],
  });
  // classifyTakeoverRowsLines itself has no content to fail on — an empty/garbage line array
  // simply matches no rows (planIdRowMatcher requires digit-only ids; '050' is digits, so this
  // exercises the "no rows found" branch, not a thrown error).
  assert.deepEqual(classifyTakeoverRowsLines([], { planId: '050', slug: 'x' }), {
    demote: [],
    kept: [],
  });
});

test('Gate 2: a stub plan with no stage at all (absent) is treated the same as stub and REFUSED', () => {
  const r = makeRepoWithPlan(); // no frontmatter at all — stage absent, specReview absent
  try {
    assert.throws(
      () => doAcquire(r.dir, '050-Infra-foo', { slug: '050-Infra-foo', 'lock-only': true }),
      /stage "\(absent\)" with no specReview/,
    );
  } finally {
    r.cleanup();
  }
});

test('Gate 2: an empty --stub-ok note is rejected (must be a real authorization, not just present)', () => {
  const r = makeRepoWithPlan({ frontmatterLines: ['stage: stub'] });
  try {
    assert.throws(
      () =>
        doAcquire(r.dir, '050-Infra-foo', {
          slug: '050-Infra-foo',
          'lock-only': true,
          'stub-ok': '   ',
        }),
      /--stub-ok.*non-empty/,
    );
  } finally {
    r.cleanup();
  }
});

// plan 1427 review F3: the shared coord-git parseArgs greedily consumes the NEXT argv
// token as `--stub-ok`'s value, so `--stub-ok --seed-write yes` binds
// stubOk="--seed-write" (non-empty — the check above alone would accept it) while
// swallowing --seed-write's own value. Reject a flag-shaped value explicitly.
test('Gate 2: --stub-ok swallowing a following flag (a value starting with "-") is rejected (F3)', () => {
  const r = makeRepoWithPlan({ frontmatterLines: ['stage: stub'] });
  try {
    assert.throws(
      () =>
        doAcquire(r.dir, '050-Infra-foo', {
          slug: '050-Infra-foo',
          'lock-only': true,
          'stub-ok': '--seed-write',
        }),
      /--stub-ok requires a non-flag authorization note/,
    );
    assert.doesNotMatch(r.lsClaims(), /refs\/claims\/050/, 'no ref leaked — the guard ran first');
  } finally {
    r.cleanup();
  }
});

test('Gate 2: specReview: exempt-mechanical on a 🟥 plan mentioning a Gate-1 pipeline field (acceptsAcuteCases) is REFUSED', () => {
  const r = makeRepoWithPlan({
    frontmatterLines: ['stage: stub', 'specReview: exempt-mechanical'],
    bodyExtra: sw(
      '\n> 🟥 **SEED-WRITE: YES** — flips acceptsAcuteCases.\n\nDemotes acceptsAcuteCases on rec-1097.\n',
    ),
    seedLane: true,
  });
  try {
    assert.throws(
      () => doAcquire(r.dir, '050-Infra-foo', { slug: '050-Infra-foo', 'lock-only': true }),
      /exempt-mechanical.*cannot cover/,
    );
    assert.doesNotMatch(r.lsClaims(), /refs\/claims\/050/, 'no ref leaked');
  } finally {
    r.cleanup();
  }
});

test('Gate 2: specReview: exempt-mechanical on a 🟥 plan NOT mentioning any Gate-1 field PASSES', () => {
  const r = makeRepoWithPlan({
    frontmatterLines: ['stage: stub', 'specReview: exempt-mechanical'],
    bodyExtra: sw('\n> 🟥 **SEED-WRITE: YES** — adds a new record shard.\n'),
    seedLane: true,
  });
  try {
    const res = doAcquire(r.dir, '050-Infra-foo', { slug: '050-Infra-foo', 'lock-only': true });
    assert.equal(res.won, true);
  } finally {
    r.cleanup();
  }
});

// --- plan 3943: a stamp of unknown provenance cannot be drained ----------------------

test('Gate 2 (3943): specReview set with specReviewBy: undeclared is REFUSED — provenance of unknown quality', () => {
  const r = makeRepoWithPlan({
    frontmatterLines: ['stage: specced', 'specReview: 9f8e7d6', 'specReviewBy: undeclared'],
  });
  try {
    assert.throws(
      () => doAcquire(r.dir, '050-Infra-foo', { slug: '050-Infra-foo', 'lock-only': true }),
      /specReviewBy: undeclared/,
    );
    assert.doesNotMatch(r.lsClaims(), /refs\/claims\/050/, 'no ref leaked — the guard ran first');
  } finally {
    r.cleanup();
  }
});

test('Batch-solo guard: single acquire of a runnable-batch member is REFUSED before the ref is acquired (plan 2459 Task 2)', () => {
  const r = makeRepoWithPlan({ full: true, basename: '050-Infra-foo.md' });
  try {
    writeBatchMdFixture(r.dir, 'batch-x', { members: ['050'] });
    assert.throws(
      () => doAcquire(r.dir, '050-Infra-foo', { slug: '050-Infra-foo', 'lock-only': true }),
      /member of runnable batch "batch-x"[\s\S]*claim-plan\.mjs batch[\s\S]*--override-batch-solo/,
    );
    assert.doesNotMatch(r.lsClaims(), /refs\/claims\/050/, 'no ref leaked — the guard ran first');
  } finally {
    r.cleanup();
  }
});

test('Batch-solo guard: an empty --override-batch-solo note is rejected (must be a real authorization, not just present)', () => {
  const r = makeRepoWithPlan({ full: true, basename: '050-Infra-foo.md' });
  try {
    writeBatchMdFixture(r.dir, 'batch-x', { members: ['050'] });
    assert.throws(
      () =>
        doAcquire(r.dir, '050-Infra-foo', {
          slug: '050-Infra-foo',
          'lock-only': true,
          'override-batch-solo': '   ',
        }),
      /--override-batch-solo.*non-empty/,
    );
  } finally {
    r.cleanup();
  }
});

// Mirrors the --stub-ok F3 guard: the shared coord-git parseFlags greedily consumes the
// NEXT argv token as a value flag's value, so a flag-shaped value must be rejected
// explicitly rather than silently swallowing the following flag.
test('Batch-solo guard: --override-batch-solo swallowing a following flag (a value starting with "-") is rejected', () => {
  const r = makeRepoWithPlan({ full: true, basename: '050-Infra-foo.md' });
  try {
    writeBatchMdFixture(r.dir, 'batch-x', { members: ['050'] });
    assert.throws(
      () =>
        doAcquire(r.dir, '050-Infra-foo', {
          slug: '050-Infra-foo',
          'lock-only': true,
          'override-batch-solo': '--seed-write',
        }),
      /--override-batch-solo requires a non-flag authorization note/,
    );
    assert.doesNotMatch(r.lsClaims(), /refs\/claims\/050/, 'no ref leaked — the guard ran first');
  } finally {
    r.cleanup();
  }
});

test('Batch-solo guard: a co-member archived only on LOCAL disk (not on origin) keeps the hold (plan 4246, review 47956f)', () => {
  const r = makeRepoWithPlan({ full: true, basename: '050-Infra-foo.md' });
  try {
    writeBatchMdFixture(r.dir, 'batch-x', { members: ['049', '050'] });
    writeArchivedPlanFixture(r, '049-Infra-archived-locally.md', { push: false });
    assert.throws(
      () => doAcquire(r.dir, '050-Infra-foo', { slug: '050-Infra-foo', 'lock-only': true }),
      /member of runnable batch "batch-x"/,
    );
  } finally {
    r.cleanup();
  }
});

test('Batch-solo guard: a co-member parked in waiting-* (NOT archived) keeps the hold (plan 4246 rule 4)', () => {
  const r = makeRepoWithPlan({ full: true, basename: '050-Infra-foo.md' });
  try {
    writeBatchMdFixture(r.dir, 'batch-x', { members: ['049', '050'] });
    const parked = join(r.dir, 'docs', 'superpowers', 'plans', 'waiting-operator');
    mkdirSync(parked, { recursive: true });
    writeFileSync(join(parked, '049-Infra-parked.md'), '# parked\n');
    assert.throws(
      () => doAcquire(r.dir, '050-Infra-foo', { slug: '050-Infra-foo', 'lock-only': true }),
      /member of runnable batch "batch-x"/,
    );
  } finally {
    r.cleanup();
  }
});

// --- plan 871: writeSessionEntryExclusive (no-clobber session entry) ----------

function makeSessionsDir() {
  const dir = mkdtempSync(join(tmpdir(), 'session-entry-'));
  mkdirSync(join(dir, 'handoff', 'sessions'), { recursive: true });
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('writeSessionEntryExclusive: writes the bare path when free', () => {
  const { dir, cleanup } = makeSessionsDir();
  try {
    const rel = writeSessionEntryExclusive(dir, {
      date: '2026-06-20',
      sessionNum: 828,
      content: 'STUB\n',
      handoffLayout: 'sessions',
    });
    assert.equal(rel, 'handoff/sessions/2026-06-20-session-828.md');
    assert.equal(readFileSync(join(dir, rel), 'utf8'), 'STUB\n');
  } finally {
    cleanup();
  }
});

test('writeSessionEntryExclusive: bumps to -Nb when the bare path is taken (never clobbers)', () => {
  const { dir, cleanup } = makeSessionsDir();
  try {
    // a sibling CLAIM stub already occupies the bare number (the 775b/777b incident shape)
    const taken = join(dir, 'handoff', 'sessions', '2026-06-20-session-828.md');
    writeFileSync(taken, 'SIBLING CLAIM — must survive\n');
    const rel = writeSessionEntryExclusive(dir, {
      date: '2026-06-20',
      sessionNum: 828,
      content: 'OUR STUB\n',
      handoffLayout: 'sessions',
    });
    assert.equal(
      rel,
      'handoff/sessions/2026-06-20-session-828b.md',
      'fell through to the b suffix',
    );
    assert.equal(
      readFileSync(taken, 'utf8'),
      'SIBLING CLAIM — must survive\n',
      'sibling untouched',
    );
    assert.equal(readFileSync(join(dir, rel), 'utf8'), 'OUR STUB\n');
  } finally {
    cleanup();
  }
});

test('writeSessionEntryExclusive: cascades b→c when both are taken', () => {
  const { dir, cleanup } = makeSessionsDir();
  try {
    const s = (suf) => join(dir, 'handoff', 'sessions', `2026-06-20-session-828${suf}.md`);
    writeFileSync(s(''), 'x\n');
    writeFileSync(s('b'), 'y\n');
    const rel = writeSessionEntryExclusive(dir, {
      date: '2026-06-20',
      sessionNum: 828,
      content: 'z\n',
      handoffLayout: 'sessions',
    });
    assert.equal(rel, 'handoff/sessions/2026-06-20-session-828c.md');
  } finally {
    cleanup();
  }
});

test('writeSessionEntryExclusive: single layout keeps the plain handoff.md write', () => {
  const { dir, cleanup } = makeSessionsDir();
  try {
    const rel = writeSessionEntryExclusive(dir, {
      date: '2026-06-20',
      sessionNum: 1,
      content: 'HANDOFF\n',
      handoffLayout: 'single',
    });
    assert.equal(rel, 'handoff.md');
    assert.equal(readFileSync(join(dir, 'handoff.md'), 'utf8'), 'HANDOFF\n');
  } finally {
    cleanup();
  }
});

// plan 958 — planStatus: a read-only holder report with a deterministic youAreHolder.
test('planStatus: an unheld plan reports { held:false }', () => {
  const r = makeBareOrigin();
  try {
    const s = planStatus(r.dir, '900');
    assert.equal(s.held, false);
    assert.equal(s.planId, '900');
  } finally {
    r.cleanup();
  }
});

test('planStatus: a held plan reports holder fields + ageSec (and youAreHolder=false for a stranger)', () => {
  const r = makeBareOrigin();
  try {
    acquireRef(r.dir, {
      planId: '901',
      message: 'claim plan=901\nsession=sid-XYZ\nhost=H1\niso=2026-06-22T10:00:00.000Z\n',
    });
    const s = planStatus(r.dir, '901', {
      now: new Date('2026-06-22T10:00:30.000Z'),
      selfId: 'someone-else',
    });
    assert.equal(s.held, true);
    assert.equal(s.sha, readHolder(r.dir, '901').sha);
    assert.match(s.sha, /^[a-f0-9]{40}$/);
    assert.equal(s.holder.sessionUuid, 'sid-XYZ');
    assert.equal(s.holder.host, 'H1');
    assert.equal(s.holder.ageSec, 30);
    assert.equal(s.youAreHolder, false);
  } finally {
    r.cleanup();
  }
});

test('planStatus: an unparseable held claim reports its sha with an unknown holder', () => {
  const r = makeBareOrigin();
  try {
    acquireRef(r.dir, { planId: '904', message: 'unparseable claim body' });
    const live = readHolder(r.dir, '904');
    assert.ok(live);
    assert.deepEqual(planStatus(r.dir, '904'), {
      planId: '904',
      held: true,
      holder: null,
      youAreHolder: false,
      ref: live.ref,
      sha: live.sha,
    });
  } finally {
    r.cleanup();
  }
});

test('planStatus: youAreHolder=true when this session id matches the stored claim session', () => {
  const r = makeBareOrigin();
  try {
    acquireRef(r.dir, {
      planId: '902',
      message: 'claim plan=902\nsession=mine-123\nhost=H\niso=2026-06-22T10:00:00.000Z\n',
    });
    const s = planStatus(r.dir, '902', { now: new Date(), selfId: 'mine-123' });
    assert.equal(s.youAreHolder, true);
  } finally {
    r.cleanup();
  }
});

test('planStatus: youAreHolder=false (never a guess) when no session id is available', () => {
  const r = makeBareOrigin();
  try {
    acquireRef(r.dir, {
      planId: '903',
      message: 'claim plan=903\nsession=x\nhost=H\niso=2026-06-22T10:00:00.000Z\n',
    });
    const s = planStatus(r.dir, '903', { now: new Date(), selfId: null });
    assert.equal(s.youAreHolder, false);
  } finally {
    r.cleanup();
  }
});

test('doAcquireBatch: rejects a count outside 2-8, no ref acquired', () => {
  const r = makeRepoWithPlans([{ basename: '1362-DQ-a.md' }]);
  try {
    assert.throws(
      () => doAcquireBatch(r.dir, ['1362'], { slug: 'batch-x' }),
      /must claim 2-8 plans \(got 1\)/,
    );
    assert.doesNotMatch(r.lsClaims(), /refs\/claims\//);
  } finally {
    r.cleanup();
  }
});

test('doAcquireBatch: rejects more than 8 plans, no ref acquired', () => {
  const ids = ['1362', '1363', '1364', '1365', '1366', '1367', '1368', '1369', '1370'];
  const r = makeRepoWithPlans(ids.map((id) => ({ basename: `${id}-DQ-a.md` })));
  try {
    assert.throws(
      () => doAcquireBatch(r.dir, ids, { slug: 'batch-x' }),
      /must claim 2-8 plans \(got 9\)/,
    );
    assert.doesNotMatch(r.lsClaims(), /refs\/claims\//);
  } finally {
    r.cleanup();
  }
});

test('doAcquireBatch: rejects a non-specced member (no --force), no ref acquired', () => {
  const r = makeRepoWithPlans([
    { basename: '1362-DQ-a.md' },
    { basename: '1365-Infra-b.md', stage: 'stub' },
  ]);
  try {
    assert.throws(
      () => doAcquireBatch(r.dir, ['1362', '1365'], { slug: 'batch-x' }),
      /plan 1365 has stage "stub", batch requires "specced"/,
    );
    assert.doesNotMatch(r.lsClaims(), /refs\/claims\//);
  } finally {
    r.cleanup();
  }
});

// plan 2844 Task 1: the batch path's own `--date` site needs the same fail-fast validation
// as doAcquire's — without it, the batch path mints the same malformed session-entry names.
test('doAcquireBatch: a malformed --date (non-ISO shape) throws BEFORE any ref is acquired (fail-fast)', () => {
  const r = makeRepoWithPlans([{ basename: '1362-DQ-a.md' }, { basename: '1365-Infra-b.md' }]);
  try {
    assert.throws(
      () =>
        doAcquireBatch(r.dir, ['1362', '1365'], {
          slug: 'batch-2026-08-04-x',
          date: '20260804',
        }),
      /--date "20260804" must be YYYY-MM-DD/,
    );
    assert.doesNotMatch(r.lsClaims(), /refs\/claims\//, 'no ref was left held after the throw');
  } finally {
    r.cleanup();
  }
});

test('doAcquireBatch: rejects mixed SEED-WRITE banners (no --force), no ref acquired', () => {
  const r = makeRepoWithPlans([
    { basename: '1362-DQ-a.md', seedWrite: 'NO' },
    { basename: '1365-Infra-b.md', seedWrite: 'YES' },
  ]);
  try {
    assert.throws(
      () => doAcquireBatch(r.dir, ['1362', '1365'], { slug: 'batch-x' }),
      /mixed SEED-WRITE banners/,
    );
    assert.doesNotMatch(r.lsClaims(), /refs\/claims\//);
  } finally {
    r.cleanup();
  }
});

// plan 1427 Gate 2: --force USED TO also bypass a stub-stage member — that was a
// batch-shaped escape hatch around the exact self-pickup bypass Gate 2 closes for
// single-plan acquire (a stage:stub plan self-claimed with no heavy-model review).
// --force alone no longer reaches stage; only --stub-ok does (below).
test('doAcquireBatch: a stub member + --force alone is REFUSED (changed semantics, plan 1427 Gate 2), no ref acquired', () => {
  const r = makeRepoWithPlans([
    { basename: '1362-DQ-a.md', stage: 'stub' },
    { basename: '1365-Infra-b.md' },
  ]);
  try {
    assert.throws(
      () => doAcquireBatch(r.dir, ['1362', '1365'], { slug: 'batch-2026-07-03-z', force: true }),
      /plan 1362 has stage "stub", batch requires "specced"/,
    );
    assert.doesNotMatch(r.lsClaims(), /refs\/claims\//, 'no ref leaked — the guard ran first');
  } finally {
    r.cleanup();
  }
});

// plan 1427 review F3: same swallowed-flag guard as the single-plan acquire test above.
test('doAcquireBatch: --stub-ok swallowing a following flag (a value starting with "-") is rejected (F3)', () => {
  const r = makeRepoWithPlans([
    { basename: '1362-DQ-a.md', stage: 'stub' },
    { basename: '1365-Infra-b.md' },
  ]);
  try {
    assert.throws(
      () =>
        doAcquireBatch(r.dir, ['1362', '1365'], {
          slug: 'batch-2026-07-03-z',
          'stub-ok': '--force',
        }),
      /--stub-ok requires a non-flag authorization note/,
    );
    assert.doesNotMatch(r.lsClaims(), /refs\/claims\//, 'no ref leaked — the guard ran first');
  } finally {
    r.cleanup();
  }
});

test('doAcquireBatch: rejects a batch slug that does not start with "batch-", no ref acquired', () => {
  const r = makeRepoWithPlans([{ basename: '1362-DQ-a.md' }, { basename: '1365-Infra-b.md' }]);
  try {
    assert.throws(
      () => doAcquireBatch(r.dir, ['1362', '1365'], { slug: '1362-DQ-not-a-batch-slug' }),
      /must start with "batch-"/,
    );
    assert.doesNotMatch(r.lsClaims(), /refs\/claims\//);
  } finally {
    r.cleanup();
  }
});

test('F-004 (plan 1313): doAcquireBatch REJECTS a batch slug outside the ASCII charset, no ref acquired', () => {
  const r = makeRepoWithPlans([{ basename: '1362-DQ-a.md' }, { basename: '1365-Infra-b.md' }]);
  try {
    assert.throws(
      () => doAcquireBatch(r.dir, ['1362', '1365'], { slug: "batch-2026-07-03-record's" }),
      /--slug/,
    );
    assert.doesNotMatch(r.lsClaims(), /refs\/claims\//);
  } finally {
    r.cleanup();
  }
});

// plan 2034: waiting-grill/ (the batched operator-grilling lane) joins STATUS_ORDER,
// so a plan parked there is claimable via activePathFor — the same operator-directed
// override posture as every other waiting lane (a normal exit is a /grill-lane session
// recording rulings and routing it out, not a direct pickup).
test('activePathFor: finds a plan parked in waiting-grill/ (plan 2034)', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    const rel = seedPlan(dir, 'waiting-grill', '458-Infra-grillme.md');
    assert.equal(activePathFor(ioFromDir(dir), '458'), rel);
  } finally {
    cleanup();
  }
});

test('2426 A1: --blocked-ok rejects a flag-shaped or empty note (mirrors --stub-ok)', () => {
  const r = makeRepoWithPlans([{ basename: '2358-Coord-x.md' }]);
  try {
    assert.throws(
      () =>
        doAcquire(r.dir, '2358', {
          slug: '2358-Coord-x',
          'blocked-ok': '--host',
          'lock-only': true,
        }),
      /--blocked-ok requires a non-flag authorization note/,
    );
    assert.throws(
      () =>
        doAcquire(r.dir, '2358', { slug: '2358-Coord-x', 'blocked-ok': '  ', 'lock-only': true }),
      /--blocked-ok "<authorization note>" must be a non-empty note/,
    );
    assert.doesNotMatch(r.lsClaims(), /refs\/claims\/2358/, 'validated before any ref is touched');
  } finally {
    r.cleanup();
  }
});

// --- plan 2891 review round 2 (CONFIRMED) --------------------------------------------------

test('plan 2891 review round 2: a FAILED origin fetch does not latch — a later claim retries it', () => {
  const r = makeRepoWithPlans([{ basename: '1362-DQ-a.md' }]);
  try {
    // Latching BEFORE the fetch meant one transient failure suppressed every later refresh for
    // the life of the process, silently reinstating the stale-ref judgement this closes. Drive
    // the real function (the latch lives in it, not in the injectable seam the call sites take):
    // origin is broken first, then repaired, and the repaired fetch must actually happen.
    const good = execFileSync('git', ['-C', r.dir, 'remote', 'get-url', 'origin'], {
      encoding: 'utf8',
    }).trim();
    execFileSync(
      'git',
      ['-C', r.dir, 'remote', 'set-url', 'origin', join(r.dir, 'no-such-remote')],
      {
        encoding: 'utf8',
      },
    );
    freshenOriginOnce(r.dir); // swallowed failure — must NOT latch
    execFileSync('git', ['-C', r.dir, 'remote', 'set-url', 'origin', good], { encoding: 'utf8' });

    // Prove the second call really fetched: advance origin/master from a sibling clone and check
    // that this checkout's remote-tracking ref moves.
    const before = execFileSync('git', ['-C', r.dir, 'rev-parse', 'origin/master'], {
      encoding: 'utf8',
    }).trim();
    const sib = mkdtempSync(join(tmpdir(), 'freshen-sib-'));
    execFileSync('git', ['clone', '-q', r.origin, sib]);
    execFileSync('git', ['-C', sib, 'config', 'user.email', 't@t.t']);
    execFileSync('git', ['-C', sib, 'config', 'user.name', 'T']);
    writeFileSync(join(sib, 'advance.txt'), 'x\n');
    execFileSync('git', ['-C', sib, 'add', 'advance.txt']);
    execFileSync('git', ['-C', sib, 'commit', '-qm', 'advance origin']);
    execFileSync('git', ['-C', sib, 'push', '-q', 'origin', 'master']);
    rmSync(sib, { recursive: true, force: true });

    freshenOriginOnce(r.dir);
    assert.notEqual(
      execFileSync('git', ['-C', r.dir, 'rev-parse', 'origin/master'], { encoding: 'utf8' }).trim(),
      before,
      'the retry actually fetched — a latch set by the failed attempt would have skipped it',
    );
  } finally {
    r.cleanup();
  }
});

// ───────────── plan 3554: verify unique ref sha after a push transport failure ─────────────

const PLAN_3554_SHA = '1111111111111111111111111111111111111111';

// plan 3756: these assertions are about the VERIFY-after-a-thrown-push behaviour, not about
// which namespace the claim lives in, so they take the ref from the seam and follow the flip.
const PLAN_3554_REF = refForPlan('3554');

const PLAN_3554_REF_RX = PLAN_3554_REF.replace(/[/]/g, '\\/');

function plan3554PushError(message = 'transport failed after send') {
  const error = new Error(message);
  error.stderr = message;
  return error;
}

function plan3554AcquireGit(lsRemoteResult) {
  const calls = [];
  const gitImpl = (_dir, args) => {
    calls.push(args);
    if (args[0] === 'mktree') return 'tree\n';
    if (args[0] === 'commit-tree') return `${PLAN_3554_SHA}\n`;
    if (args[0] === 'push') throw plan3554PushError();
    if (args[0] === 'ls-remote') {
      if (lsRemoteResult instanceof Error) throw lsRemoteResult;
      return lsRemoteResult;
    }
    throw new Error(`unexpected git call: ${args.join(' ')}`);
  };
  return { calls, gitImpl };
}

test('plan 3554: acquireRef recovers a landed win after the push transport throws', () => {
  const ref = refForPlan('3554');
  const fake = plan3554AcquireGit(`${PLAN_3554_SHA}\t${ref}\n`);
  const warnings = [];
  const originalConsoleError = console.error;
  console.error = (...args) => warnings.push(args.join(' '));
  try {
    assert.deepEqual(
      acquireRef('/fake', { planId: '3554', message: 'claim', gitImpl: fake.gitImpl }),
      { won: true, ref, sha: PLAN_3554_SHA },
    );
    assert.equal(warnings.length, 1);
    assert.match(
      warnings[0],
      new RegExp(`WARNING.*${PLAN_3554_REF_RX}.*transport failed after send`, 's'),
    );
  } finally {
    console.error = originalConsoleError;
  }
});

test('plan 3554: acquireRef reports lost when verification finds a foreign sha', () => {
  const ref = refForPlan('3554');
  const fake = plan3554AcquireGit(`${'2'.repeat(40)}\t${ref}\n`);
  assert.deepEqual(
    acquireRef('/fake', { planId: '3554', message: 'claim', gitImpl: fake.gitImpl }),
    { won: false, lost: true, ref },
  );
});

test('plan 3554: acquireRef preserves the push failure when verification finds no ref', () => {
  const fake = plan3554AcquireGit('');
  assert.throws(
    () => acquireRef('/fake', { planId: '3554', message: 'claim', gitImpl: fake.gitImpl }),
    new RegExp(`push to ${PLAN_3554_REF_RX} failed.*transport failed after send`, 's'),
  );
});

test('plan 3554: acquireRef names both failures when verification also throws', () => {
  const fake = plan3554AcquireGit(new Error('ls-remote unavailable'));
  assert.throws(
    () => acquireRef('/fake', { planId: '3554', message: 'claim', gitImpl: fake.gitImpl }),
    (error) => {
      assert.match(error.message, /transport failed after send/);
      assert.match(error.message, /ls-remote unavailable/);
      return true;
    },
  );
});

test('plan 3554: acquireRef does not verify a normal non-ff loss', () => {
  const fake = plan3554AcquireGit('must not be read');
  const nonFastForward = plan3554PushError('[rejected] claim -> claim (non-fast-forward)');
  fake.gitImpl = (_dir, args) => {
    fake.calls.push(args);
    if (args[0] === 'mktree') return 'tree\n';
    if (args[0] === 'commit-tree') return `${PLAN_3554_SHA}\n`;
    if (args[0] === 'push') throw nonFastForward;
    throw new Error(`unexpected git call: ${args.join(' ')}`);
  };
  assert.deepEqual(
    acquireRef('/fake', { planId: '3554', message: 'claim', gitImpl: fake.gitImpl }),
    { won: false, lost: true, ref: PLAN_3554_REF },
  );
  // plan 3554's point was that an ORDINARY contention loss must not do recovery work. That
  // still holds, but plan 3756 changed what "ordinary" costs: a non-ff no longer proves a
  // live holder, since a released claim is now a tombstone the ref still points at, so the
  // tip is read once to tell the two apart. What must NOT happen is a second push — no
  // re-acquire, no verification write — and that is what this now asserts.
  assert.equal(fake.calls.filter((args) => args[0] === 'push').length, 1);
});

function plan3554CounterGit(verificationResult) {
  let lsRemoteCalls = 0;
  return (_dir, args) => {
    if (args[0] === 'ls-remote') {
      lsRemoteCalls += 1;
      // The counter is ABSENT at mint time — that is this fixture's premise. Since plan
      // 3756 "absent" takes TWO reads, not one: the live counter ref, then the retired
      // `refs/coord/session-counter` the new one seeds itself from. Both must answer
      // empty, or the seed path would fetch a ref this fake does not serve. Reads from
      // the third on are the post-push verification the tests are actually about.
      return lsRemoteCalls <= 2 ? '' : verificationResult;
    }
    if (args[0] === 'mktree') return 'tree\n';
    if (args[0] === 'commit-tree') return `${PLAN_3554_SHA}\n`;
    if (args[0] === 'push') throw plan3554PushError('counter transport failed');
    throw new Error(`unexpected git call: ${args.join(' ')}`);
  };
}

test('plan 3554: mintSessionNumber returns its number when the thrown push landed', () => {
  const gitImpl = plan3554CounterGit(`${PLAN_3554_SHA}\t${coordRef('session-counter')}\n`);
  assert.equal(mintSessionNumber('/fake', { gitImpl }), 1);
});

test('plan 3554: mintSessionNumber preserves the push failure when the counter ref is absent', () => {
  const gitImpl = plan3554CounterGit('');
  assert.throws(() => mintSessionNumber('/fake', { gitImpl }), /counter transport failed/);
});

test('plan 3554 rework F1: verification ignores other refs, peel lines, and noise', () => {
  const requestedRef = PLAN_3554_REF;
  const fake = plan3554AcquireGit(
    [
      `${PLAN_3554_SHA}\trefs/claims/other`,
      `${PLAN_3554_SHA}\t${requestedRef}^{}`,
      'remote helper diagnostic noise',
      '',
    ].join('\n'),
  );
  assert.throws(
    () => acquireRef('/fake', { planId: '3554', message: 'claim', gitImpl: fake.gitImpl }),
    new RegExp(`push to ${PLAN_3554_REF_RX} failed.*transport failed after send`, 's'),
  );
});

test('plan 3554 rework F2: failed-push verification caps ls-remote', () => {
  let lsRemoteOptions;
  const gitImpl = (_dir, args, options) => {
    if (args[0] === 'mktree') return 'tree\n';
    if (args[0] === 'commit-tree') return `${PLAN_3554_SHA}\n`;
    if (args[0] === 'push') throw plan3554PushError();
    if (args[0] === 'ls-remote') {
      lsRemoteOptions = options;
      return '';
    }
    throw new Error(`unexpected git call: ${args.join(' ')}`);
  };
  assert.throws(
    () => acquireRef('/fake', { planId: '3554', message: 'claim', gitImpl }),
    /transport failed after send/,
  );
  // plan 4087 T2 (S3): ls-remote is now capped by the ONE derived cap (derivedReadTimeoutMs),
  // not a bare CLAIM_READ_TIMEOUT_MS/lsRemoteTimed-default constant. For '/fake' (no real
  // journal) there is no measurement, so the derivation answers with its CEILING (30000) — an
  // unknown box gets the generous cap, never the retired 5s one. See the source-check test and
  // the T2 retry test below for the parts a numeric-equality assertion alone cannot show.
  assert.equal(lsRemoteOptions.timeout, 30000);
});

// plan 4087 T2 (S3): CLAIM_READ_TIMEOUT_MS retired — every former site now shares the ONE
// derived cap, either via lsRemoteTimed's own default or by calling derivedReadTimeoutMs(mainDir)
// directly for the fetch-shaped calls lsRemoteTimed's ls-remote-only shape cannot cover.

// plan 4087 T2 (S3): the ONE retry with a doubled cap, at the read whose failure used to make
// `acquireRef` throw a hard "push failed AND verification failed" error instead of degrading to
// a plain `lost` — see verifyRemoteRef's own header comment for why this is the read the ledger's
// acquire-gives-up incidents are actually about. A single ETIMEDOUT on the first read must not
// fail the claim when the retry (at 2x the cap) succeeds.
test('plan 4087 T2 (S3): acquireRef retries a timed-out verification ONCE with a doubled cap, and still wins', () => {
  const ref = refForPlan('3554');
  const lsRemoteOpts = [];
  let lsRemoteAttempt = 0;
  const gitImpl = (_dir, args, opts) => {
    if (args[0] === 'mktree') return 'tree\n';
    if (args[0] === 'commit-tree') return `${PLAN_3554_SHA}\n`;
    if (args[0] === 'push') throw plan3554PushError();
    if (args[0] === 'ls-remote') {
      lsRemoteAttempt += 1;
      lsRemoteOpts.push(opts);
      if (lsRemoteAttempt === 1) {
        const e = new Error('ls-remote ETIMEDOUT');
        e.code = 'ETIMEDOUT';
        throw e;
      }
      return `${PLAN_3554_SHA}\t${ref}\n`;
    }
    throw new Error(`unexpected git call: ${args.join(' ')}`);
  };
  const warnings = [];
  const originalConsoleError = console.error;
  console.error = (...args) => warnings.push(args.join(' '));
  try {
    assert.deepEqual(
      acquireRef('/fake', { planId: '3554', message: 'claim', gitImpl }),
      { won: true, ref, sha: PLAN_3554_SHA },
      'a timed-out-then-successful verification must still report the real win, never a false loss or a thrown error',
    );
  } finally {
    console.error = originalConsoleError;
  }
  assert.equal(
    lsRemoteAttempt,
    2,
    'exactly ONE retry — never zero (the timeout must not be swallowed) and never more than one',
  );
  assert.ok(
    lsRemoteOpts[1].timeout > lsRemoteOpts[0].timeout,
    'the retry must use a STRICTLY larger (doubled) cap than the first attempt',
  );
  assert.equal(
    lsRemoteOpts[1].timeout,
    lsRemoteOpts[0].timeout * 2,
    "the retry cap must be exactly double the first attempt's cap",
  );
});

test('plan 4087 T2 (S3): a NON-timeout verification failure is never retried', () => {
  const realErr = new Error('ls-remote: permission denied');
  let lsRemoteCalls = 0;
  const gitImpl = (_dir, args) => {
    if (args[0] === 'mktree') return 'tree\n';
    if (args[0] === 'commit-tree') return `${PLAN_3554_SHA}\n`;
    if (args[0] === 'push') throw plan3554PushError();
    if (args[0] === 'ls-remote') {
      lsRemoteCalls += 1;
      throw realErr;
    }
    throw new Error(`unexpected git call: ${args.join(' ')}`);
  };
  assert.throws(
    () => acquireRef('/fake', { planId: '3554', message: 'claim', gitImpl }),
    (error) => {
      assert.match(error.message, /permission denied/);
      return true;
    },
  );
  assert.equal(
    lsRemoteCalls,
    1,
    'an ordinary (non-timeout) failure must surface immediately, never retried',
  );
});

test('plan 3554 rework F3: unchanged counter tip preserves the original push failure', () => {
  const oldSha = '3'.repeat(40);
  let pushCalls = 0;
  let lsRemoteCalls = 0;
  const original = plan3554PushError('counter permission denied');
  const gitImpl = (_dir, args) => {
    if (args[0] === 'ls-remote') {
      lsRemoteCalls += 1;
      return `${oldSha}\trefs/coord/session-counter\n`;
    }
    if (args[0] === 'fetch') return '';
    if (args[0] === 'cat-file') return 'tree tree\n\nsession=8\n';
    if (args[0] === 'mktree') return 'tree\n';
    if (args[0] === 'commit-tree') return `${PLAN_3554_SHA}\n`;
    if (args[0] === 'push') {
      pushCalls += 1;
      throw original;
    }
    throw new Error(`unexpected git call: ${args.join(' ')}`);
  };
  assert.throws(
    () => mintSessionNumber('/fake', { gitImpl }),
    (error) => error === original,
  );
  assert.equal(pushCalls, 1);
  // plan 3756: three reads, not two — the live counter, the RETIRED counter (whose value is
  // taken into account on every mint so a pre-flip session that ran ahead cannot have its
  // numbers reissued), and the post-failure verification this test is about.
  assert.equal(lsRemoteCalls, 3);
});

test('plan 3554 rework F4: identical counter inputs produce unique parseable commit bodies', async () => {
  const messages = [];
  let commitNumber = 0;
  const gitImpl = (_dir, args) => {
    if (args[0] === 'ls-remote') return '';
    if (args[0] === 'mktree') return 'tree\n';
    if (args[0] === 'commit-tree') {
      messages.push(args[args.indexOf('-m') + 1]);
      commitNumber += 1;
      return `${String(commitNumber).repeat(40)}\n`;
    }
    if (args[0] === 'push') return '';
    throw new Error(`unexpected git call: ${args.join(' ')}`);
  };
  assert.equal(mintSessionNumber('/fake', { gitImpl }), 1);
  assert.equal(mintSessionNumber('/fake', { gitImpl }), 1);
  const { nextSessionNumber: parseCounterMessage } = await import('./claim-plan-lib.mjs');
  assert.equal(parseCounterMessage(messages[0]), 2);
  assert.equal(parseCounterMessage(messages[1]), 2);
  assert.notEqual(messages[0], messages[1]);
});

test('plan 3554 rework F5: verified foreign holder warns once while returning lost', () => {
  const ref = refForPlan('3554');
  const fake = plan3554AcquireGit(`${'4'.repeat(40)}\t${ref}\n`);
  const warnings = [];
  const originalConsoleError = console.error;
  console.error = (...args) => warnings.push(args.join(' '));
  try {
    assert.deepEqual(
      acquireRef('/fake', { planId: '3554', message: 'claim', gitImpl: fake.gitImpl }),
      { won: false, lost: true, ref },
    );
  } finally {
    console.error = originalConsoleError;
  }
  assert.equal(warnings.length, 1);
  assert.match(
    warnings[0],
    new RegExp(`WARNING.*${PLAN_3554_REF_RX}.*transport failed after send`, 's'),
  );
});

// --- plan 4136 E5: the three coord push sites get a measured deadline ------------
//
// 4087's review (findings 1g1m81 mirror / 1s9uvj1 counter / 149q8uz projection) flagged all
// three as still uncapped. Every case below drives the timeout purely through the injectable
// `gitImpl`/`_git` seam — a real ETIMEDOUT-shaped Error, exactly like coord-git.test.mjs's own
// boundedGit fixtures — never a real clock or a real git process.
function etimedout(message) {
  const e = new Error(message);
  e.code = 'ETIMEDOUT';
  return e;
}

test('plan 4136 E5 (1g1m81): mirrorLegacyCounter push timeout is swallowed — best-effort mirror unaffected', () => {
  const legacySha = 'a'.repeat(40);
  const legacyRef = legacyCoordRef('session-counter');
  const calls = [];
  const gitImpl = (_dir, args, opts) => {
    calls.push(args[0]);
    if (args[0] === 'ls-remote') return `${legacySha}\t${legacyRef}\n`;
    if (args[0] === 'fetch') return '';
    if (args[0] === 'cat-file') return 'tree tree\n\nsession=3\nnonce=x\n'; // nextSessionNumber -> 4
    if (args[0] === 'mktree') return 'tree\n';
    if (args[0] === 'commit-tree') return `${'b'.repeat(40)}\n`;
    if (args[0] === 'push') throw etimedout('legacy counter push ETIMEDOUT');
    throw new Error(`unexpected git call: ${args.join(' ')} (opts=${JSON.stringify(opts)})`);
  };
  // n=5 > nextSessionNumber(body)=4, so the early "never lower it" return does not fire and
  // the push actually gets attempted — the case this test needs to exercise the timeout.
  assert.doesNotThrow(() => mirrorLegacyCounter('/fake', 5, { gitImpl }));
  assert.ok(calls.includes('push'), 'the mirror push must actually have been attempted');
});

test('plan 4136 E5 (1s9uvj1): counter push timeout -> verifyRemoteRef says ours -> mintSessionNumber returns n', () => {
  const ref = coordRef('session-counter');
  let lsRemoteCalls = 0;
  const commitSha = 'c'.repeat(40);
  const gitImpl = (_dir, args) => {
    if (args[0] === 'ls-remote') {
      lsRemoteCalls += 1;
      // First two reads: live counter absent, legacy counter absent (mirrorLegacyCounter's own
      // read, reached only after a successful — here, verified-successful — counter push).
      // Third: the post-timeout verification this test is about.
      return lsRemoteCalls <= 2 ? '' : `${commitSha}\t${ref}\n`;
    }
    if (args[0] === 'mktree') return 'tree\n';
    if (args[0] === 'commit-tree') return `${commitSha}\n`;
    if (args[0] === 'push') throw etimedout('counter push ETIMEDOUT');
    throw new Error(`unexpected git call: ${args.join(' ')}`);
  };
  assert.equal(mintSessionNumber('/fake', { gitImpl }), 1);
});

// plan 6924 (Design 4): the four session-counter reads retry ONCE at a doubled cap on ETIMEDOUT.
test('plan 6924: mintSessionNumber retries a timed-out counter read once at twice the cap', () => {
  const ref = coordRef('session-counter');
  const commitSha = 'c'.repeat(40);
  const lsCaps = [];
  let lsCalls = 0;
  const gitImpl = (_dir, args, opts) => {
    if (args[0] === 'ls-remote') {
      lsCalls += 1;
      lsCaps.push(opts?.timeout);
      if (lsCalls === 1) throw etimedout('ls-remote ETIMEDOUT');
      // read 2 = the retried live-counter read (absent), read 3 = legacy (absent), then verify.
      return lsCalls <= 3 ? '' : `${commitSha}\t${ref}\n`;
    }
    if (args[0] === 'mktree') return 'tree\n';
    if (args[0] === 'commit-tree') return `${commitSha}\n`;
    if (args[0] === 'push') throw etimedout('counter push ETIMEDOUT');
    throw new Error(`unexpected git call: ${args.join(' ')}`);
  };
  assert.equal(mintSessionNumber('/fake', { gitImpl }), 1);
  assert.equal(lsCalls >= 3, true);
  assert.equal(lsCaps[1], lsCaps[0] * 2, 'the retry runs at exactly twice the first cap');
});

test('plan 6924: mintSessionNumber throws after two time-outs, naming the git call and both caps', () => {
  const caps = [];
  const gitImpl = (_dir, args, opts) => {
    if (args[0] === 'ls-remote') {
      caps.push(opts?.timeout);
      throw etimedout('ls-remote ETIMEDOUT');
    }
    throw new Error(`unexpected git call: ${args.join(' ')}`);
  };
  assert.throws(
    () => mintSessionNumber('/fake', { gitImpl }),
    (e) => {
      assert.equal(e.code, 'ETIMEDOUT');
      assert.match(e.message, /git ls-remote origin .*session-counter/);
      assert.match(e.message, new RegExp(`caps ${caps[0]} ms and ${caps[0] * 2} ms`));
      return true;
    },
  );
  assert.equal(caps.length, 2, 'exactly one retry');
});

// --- gcProbeRefs (plan 3812) ------------------------------------------------------
//
// The sibling sweep to gcReleasedClaimRefs, for the probe namespace coord-probe.mjs
// writes to. Unlike a claim ref, a probe ref carries no tombstone requirement — nothing
// ever reads a probe ref back, so ANY ref matching PROBE_GLOB is reap-eligible. Hermetic
// throughout: every case drives the injectable `_git` seam, no network, no real push.

function fakeGcGit({ lsOut = '', pushImpl } = {}) {
  const calls = [];
  const _git = (dir, args, opts) => {
    calls.push(args);
    if (args[0] === 'ls-remote') return lsOut;
    if (args[0] === 'push') {
      if (pushImpl) return pushImpl(args, opts);
      return '';
    }
    throw new Error(`fakeGcGit: unexpected git call: ${args.join(' ')}`);
  };
  return { _git, calls };
}

// plan 6155: the sweeps delete in leased chunks, read every claim tip in one batch, and keep the
// old guarantees: a held claim is never a candidate, a stale lease fails only its own ref.
test('gcReleasedClaimRefs (plan 6155): batched read + chunked delete against a real remote', () => {
  const root = mkdtempSync(join(tmpdir(), 'gc-claims-6155-'));
  try {
    const run = (dir, args) =>
      execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: process.env }).trim();
    const remote = join(root, 'remote.git');
    const local = join(root, 'local');
    execFileSync('git', ['init', '-q', '--bare', remote]);
    execFileSync('git', ['init', '-q', local]);
    run(local, ['remote', 'add', 'origin', remote]);
    const tree = run(local, ['write-tree']);
    const mk = (msg) =>
      execFileSync('git', ['-C', local, 'commit-tree', tree, '-F', '-'], {
        input: msg,
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 't',
          GIT_AUTHOR_EMAIL: 't@t',
          GIT_COMMITTER_NAME: 't',
          GIT_COMMITTER_EMAIL: 't@t',
        },
      }).trim();
    const who = { sessionUuid: 's', host: 'h', iso: '2026-11-14T00:00:00Z' };
    const released = ['7001', '7002', '7003'];
    for (const id of released)
      run(local, [
        'push',
        '-q',
        'origin',
        `${mk(buildTombstoneMessage({ planId: id, ...who }))}:${claimRef(id)}`,
      ]);
    run(local, [
      'push',
      '-q',
      'origin',
      `${mk(buildClaimMessage({ planId: '7004', ...who }))}:${claimRef('7004')}`,
    ]);

    // Record every call through the real git, so a silently failing batch (which would fall back
    // to the slow per-ref read and still pass) shows up as a thrown call.
    const calls = [];
    const _git = (dir, args, opts) => {
      try {
        const out = git(dir, args, opts);
        calls.push(args[0]);
        return out;
      } catch (e) {
        calls.push(`${args[0]} THREW`);
        throw e;
      }
    };
    const dry = gcReleasedClaimRefs(local, { _git });
    assert.deepEqual(dry.candidates.map((c) => c.planId).sort(), released);
    assert.deepEqual(calls, ['ls-remote', 'fetch', 'for-each-ref'], 'batched read, no fallback');

    calls.length = 0;
    const r = gcReleasedClaimRefs(local, { apply: true, _git });
    assert.deepEqual(calls, ['ls-remote', 'fetch', 'for-each-ref', 'push'], 'one chunked push');
    assert.deepEqual(r.reaped.map((c) => c.planId).sort(), released);
    assert.deepEqual(r.failed, []);
    const left = run(local, ['ls-remote', 'origin', 'refs/heads/coord/claims/*']);
    assert.match(left, /coord\/claims\/7004$/u, 'the held claim survives');
    assert.equal(left.split('\n').length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('gcReleasedClaimRefs (plan 6155): a claim re-taken after the ls-remote is never a candidate', () => {
  const ref = claimRef('7010');
  const listed = 'a'.repeat(40); // the tombstone ls-remote saw
  const now = 'b'.repeat(40); // re-claimed before the snapshot fetch
  const who = { planId: '7010', sessionUuid: 's', host: 'h', iso: '2026-11-14T00:00:00Z' };
  const _git = (_dir, args) => {
    if (args[0] === 'ls-remote') return `${listed}\t${ref}\n`;
    if (args[0] === 'fetch') return '';
    if (args[0] === 'for-each-ref') return `${now}\0${buildClaimMessage(who)}\x1e`;
    throw new Error(`unexpected git ${args.join(' ')}`);
  };
  const r = gcReleasedClaimRefs('/fake-6155', { _git, apply: true });
  assert.deepEqual(r.candidates, []);
  assert.deepEqual(r.reaped, []);
});

test('gcProbeRefs (plan 6155): 250 refs go out as 3 leased pushes; one stale lease fails alone', () => {
  const refs = Array.from({ length: 250 }, (_, i) => PROBE_GLOB.replace('*', `zzz-${i}`));
  const lsOut = refs.map((r, i) => `${(i + 1).toString(16).padStart(40, '0')}\t${r}`).join('\n');
  const stale = refs[5];
  const { _git, calls } = fakeGcGit({
    lsOut,
    pushImpl: (args) => {
      const deletes = args.filter((a) => a.startsWith(':'));
      const lines = deletes.map((d) =>
        d.slice(1) === stale
          ? `!\t(delete):${d.slice(1)}\t[rejected] (stale info)`
          : `-\t${d}\t[deleted]`,
      );
      const out = `To origin\n${lines.join('\n')}\nDone\n`;
      if (deletes.some((d) => d.slice(1) === stale)) {
        const e = new Error('failed to push some refs');
        e.stdout = out;
        throw e;
      }
      return out;
    },
  });
  const r = gcProbeRefs('/fake', { _git, apply: true });
  const pushes = calls.filter((c) => c[0] === 'push');
  assert.equal(pushes.length, 3, 'chunks of 100, no per-ref retries');
  for (const p of pushes) {
    const leases = p.filter((a) => a.startsWith('--force-with-lease='));
    assert.equal(leases.length, p.filter((a) => a.startsWith(':')).length, 'one lease per ref');
  }
  assert.equal(r.reaped.length, 249);
  assert.deepEqual(
    r.failed.map((f) => [f.ref, f.error]),
    [[stale, '[rejected] (stale info)']],
  );
});

test('gcProbeRefs (plan 6155): an unreadable chunk falls back to one push per ref', () => {
  const refs = [PROBE_GLOB.replace('*', 'zzz-a'), PROBE_GLOB.replace('*', 'zzz-b')];
  const lsOut = refs.map((r, i) => `${String(i + 1).repeat(40)}\t${r}`).join('\n');
  const { _git, calls } = fakeGcGit({
    lsOut,
    pushImpl: (args) => {
      if (args.includes('--porcelain')) throw new Error('connection reset'); // no stdout
      return '';
    },
  });
  const r = gcProbeRefs('/fake', { _git, apply: true });
  assert.equal(calls.filter((c) => c[0] === 'push').length, 3, 'one chunk, then one per ref');
  assert.equal(r.reaped.length, 2);
});

// Review findings 5f03ce / 0cf511: an unreadable reply is settled by one ls-remote of the chunk's
// refs, never by a blind push per ref.
function lostReplyGit({ lsOut, liveAfter, lsFails = false }) {
  const calls = [];
  const _git = (_dir, args) => {
    calls.push(args);
    if (args[0] === 'ls-remote' && args[args.length - 1] === PROBE_GLOB) return lsOut;
    if (args[0] === 'ls-remote') {
      if (lsFails) throw new Error('fatal: unable to access - connection reset');
      return liveAfter;
    }
    if (args.includes('--porcelain')) throw new Error('connection reset'); // reply lost
    return '';
  };
  return { _git, calls };
}

test('pushLeasedDeletes (plan 6155): refs already gone after a lost reply count as reaped', () => {
  const refs = ['zzz-a', 'zzz-b'].map((s) => PROBE_GLOB.replace('*', s));
  const lsOut = refs.map((r, i) => `${String(i + 1).repeat(40)}\t${r}`).join('\n');
  const { _git, calls } = lostReplyGit({ lsOut, liveAfter: '' });
  const r = gcProbeRefs('/fake', { _git, apply: true });
  assert.equal(r.reaped.length, 2);
  assert.deepEqual(r.failed, []);
  assert.equal(calls.filter((c) => c[0] === 'push').length, 1, 'no per-ref retries');
});

test('pushLeasedDeletes (plan 6155): an unreachable remote fails the chunk, no push storm', () => {
  const refs = Array.from({ length: 150 }, (_, i) => PROBE_GLOB.replace('*', `zzz-${i}`));
  const lsOut = refs.map((r, i) => `${(i + 1).toString(16).padStart(40, '0')}\t${r}`).join('\n');
  const { _git, calls } = lostReplyGit({ lsOut, lsFails: true });
  const r = gcProbeRefs('/fake', { _git, apply: true });
  assert.equal(calls.filter((c) => c[0] === 'push').length, 2, 'one push per chunk only');
  assert.equal(r.reaped.length, 0);
  assert.equal(r.failed.length, 150);
  assert.match(r.failed[0].error, /unreadable.*connection reset/);
});

// Review finding b97c2d: a delete rejected because someone else already removed the ref is reaped;
// a rejection whose ref is still there stays failed and is not retried alone.
test('pushLeasedDeletes (plan 6155): a rejected delete of an already-gone ref counts as reaped', () => {
  const gone = PROBE_GLOB.replace('*', 'zzz-gone');
  const kept = PROBE_GLOB.replace('*', 'zzz-kept');
  const lsOut = [`${'a'.repeat(40)}\t${gone}`, `${'b'.repeat(40)}\t${kept}`].join('\n');
  const calls = [];
  const _git = (_dir, args) => {
    calls.push(args);
    if (args[0] === 'ls-remote' && args[args.length - 1] === PROBE_GLOB) return lsOut;
    if (args[0] === 'ls-remote') return `${'b'.repeat(40)}\t${kept}\n`; // `gone` vanished
    const e = new Error('failed to push some refs');
    e.stdout = `!\t(delete):${gone}\t[rejected] (stale info)\n!\t(delete):${kept}\t[remote rejected] (deny deleting)\nDone\n`;
    throw e;
  };
  const r = gcProbeRefs('/fake', { _git, apply: true });
  assert.deepEqual(r.reaped, [{ ref: gone, sha: 'a'.repeat(40) }]);
  assert.deepEqual(
    r.failed.map((f) => [f.ref, f.error]),
    [[kept, '[remote rejected] (deny deleting)']],
  );
  assert.equal(calls.filter((c) => c[0] === 'push').length, 1, 'no per-ref retry of a rejection');
});

test('pushLeasedDeletes (plan 6155): a ref that moved after a lost reply is left alone', () => {
  const ref = PROBE_GLOB.replace('*', 'zzz-moved');
  const { _git, calls } = lostReplyGit({
    lsOut: `${'a'.repeat(40)}\t${ref}`,
    liveAfter: `${'b'.repeat(40)}\t${ref}`,
  });
  const r = gcProbeRefs('/fake', { _git, apply: true });
  assert.equal(calls.filter((c) => c[0] === 'push').length, 1);
  assert.deepEqual(r.reaped, []);
  assert.match(r.failed[0].error, /moved/);
});

test('gcProbeRefs: dry run (no --apply) lists candidates and deletes nothing', () => {
  const lsOut = [
    `aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\t${PROBE_GLOB.replace('*', 'zzz-111')}`,
    `bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\t${PROBE_GLOB.replace('*', 'zzz-222')}`,
  ].join('\n');
  const { _git, calls } = fakeGcGit({ lsOut });

  const r = gcProbeRefs('/fake', { _git });

  assert.equal(r.applied, false);
  assert.equal(r.reaped.length, 0);
  assert.equal(r.candidates.length, 2);
  assert.ok(!calls.some((c) => c[0] === 'push'), 'a dry run must never push');
});

test('gcProbeRefs: no PROBE_GLOB refs on origin is a clean no-op', () => {
  const { _git, calls } = fakeGcGit({ lsOut: '' });
  const r = gcProbeRefs('/fake', { _git, apply: true });
  assert.deepEqual(r.candidates, []);
  assert.deepEqual(r.reaped, []);
  assert.ok(!calls.some((c) => c[0] === 'push'));
});

test('gcProbeRefs: --apply deletes each candidate leased to the sha the sweep observed', () => {
  const ref = PROBE_GLOB.replace('*', 'zzz-abc');
  const sha = 'c'.repeat(40);
  const { _git, calls } = fakeGcGit({ lsOut: `${sha}\t${ref}` });

  const r = gcProbeRefs('/fake', { _git, apply: true });

  assert.equal(r.applied, true);
  assert.equal(r.reaped.length, 1);
  assert.deepEqual(r.reaped[0], { ref, sha });
  const pushCall = calls.find((c) => c[0] === 'push');
  assert.ok(pushCall, 'must push a delete for the candidate');
  // Leased to the observed sha, never a blind force — a probe that were somehow
  // re-created between the read and the delete must not have its fresh ref clobbered.
  assert.ok(pushCall.includes(`--force-with-lease=${ref}:${sha}`));
  assert.ok(pushCall.includes(`:${ref}`), 'the refspec must be a delete (":<ref>")');
});

test('gcProbeRefs: a failed delete is reported in `failed`, not silently dropped', () => {
  const ref = PROBE_GLOB.replace('*', 'zzz-fail');
  const sha = 'd'.repeat(40);
  const { _git } = fakeGcGit({
    lsOut: `${sha}\t${ref}`,
    pushImpl: () => {
      throw new Error('fatal: unable to access - 403');
    },
  });

  const r = gcProbeRefs('/fake', { _git, apply: true });

  assert.equal(r.reaped.length, 0);
  assert.equal(r.failed.length, 1);
  assert.equal(r.failed[0].ref, ref);
  assert.match(r.failed[0].error, /403/);
});

test('gcProbeRefs: reuses HUSKY0 for the delete push env, same as gcReleasedClaimRefs', () => {
  const ref = PROBE_GLOB.replace('*', 'zzz-env');
  const sha = 'e'.repeat(40);
  let seenEnv;
  const { _git } = fakeGcGit({
    lsOut: `${sha}\t${ref}`,
    pushImpl: (_args, opts) => {
      seenEnv = opts?.env;
      return '';
    },
  });

  gcProbeRefs('/fake', { _git, apply: true });

  assert.ok(seenEnv, 'the delete push must pass an explicit env');
  assert.equal(seenEnv.HUSKY, '0');
});

test('gcProbeRefs: ignores an ls-remote line that is not actually a probe ref', () => {
  // Defensive: a hermetic caller could stub a wildcard ls-remote and return junk.
  const { _git } = fakeGcGit({ lsOut: `aaaa\trefs/heads/coord/claims/3756\n` });
  const r = gcProbeRefs('/fake', { _git });
  assert.deepEqual(r.candidates, []);
});

// plan 3812 round 2: coordProbe already accepts `--remote` (a probe can be pushed to a
// non-default remote), but gcProbeRefs hard-coded 'origin' on both the ls-remote and the
// delete push — a probe pushed to a non-default remote was never reaped. `remote` defaults to
// 'origin' so the CLI's existing call (which passes nothing) is byte-identical.
test('gcProbeRefs: honours a non-default `remote` option on BOTH the ls-remote and the delete push', () => {
  const ref = PROBE_GLOB.replace('*', 'zzz-remote');
  const sha = 'f'.repeat(40);
  const calls = [];
  const _git = (dir, args, opts) => {
    calls.push({ args, opts });
    if (args[0] === 'ls-remote') return `${sha}\t${ref}`;
    if (args[0] === 'push') return '';
    throw new Error(`unexpected git call: ${args.join(' ')}`);
  };

  const r = gcProbeRefs('/fake', { _git, apply: true, remote: 'upstream' });

  assert.equal(r.reaped.length, 1);
  const lsCall = calls.find((c) => c.args[0] === 'ls-remote');
  assert.ok(lsCall, 'must ls-remote');
  assert.ok(lsCall.args.includes('upstream'), 'ls-remote must target the given remote');
  assert.ok(
    !lsCall.args.includes('origin'),
    'ls-remote must NOT default to origin when given a remote',
  );
  const pushCall = calls.find((c) => c.args[0] === 'push');
  assert.ok(pushCall, 'must push a delete');
  assert.ok(pushCall.args.includes('upstream'), 'delete push must target the given remote');
  assert.ok(
    !pushCall.args.includes('origin'),
    'delete push must NOT default to origin when given a remote',
  );
});

test('gcProbeRefs: default remote stays "origin" when the option is omitted', () => {
  const ref = PROBE_GLOB.replace('*', 'zzz-default');
  const sha = 'a'.repeat(40);
  const { _git, calls } = fakeGcGit({ lsOut: `${sha}\t${ref}` });

  gcProbeRefs('/fake', { _git, apply: true });

  const lsCall = calls.find((c) => c[0] === 'ls-remote');
  assert.ok(lsCall.includes('origin'));
  const pushCall = calls.find((c) => c[0] === 'push');
  assert.ok(pushCall.includes('origin'));
});

test('plan 6924: rebindWorktreeOwnerOnTakeover — a binding equal to the new holder returns self and writes nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rebind-owner-self-'));
  try {
    const wt = join(dir, '.claude', 'worktrees', '050-Infra-foo');
    mkdirSync(wt, { recursive: true });
    const bytes = JSON.stringify({ sessionUuid: 'sess-A', host: 'H' });
    writeFileSync(join(wt, '.owner'), bytes);
    assert.deepEqual(rebindWorktreeOwnerOnTakeover(dir, '050-Infra-foo', { holder: 'sess-A' }), {
      action: 'self',
    });
    assert.equal(readFileSync(join(wt, '.owner'), 'utf8'), bytes, 'untouched');
    assert.equal(
      rebindWorktreeOwnerOnTakeover(dir, '050-Infra-foo', { holder: 'sess-B' }).action,
      'rebound',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plan 4502 S6: rebindWorktreeOwnerOnTakeover — absent and already-unbound markers are left alone', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rebind-owner-'));
  try {
    assert.deepEqual(rebindWorktreeOwnerOnTakeover(dir, '050-Infra-foo'), { action: 'absent' });
    const wt = join(dir, '.claude', 'worktrees', '050-Infra-foo');
    mkdirSync(wt, { recursive: true });
    const unbound = JSON.stringify({ host: 'H', sessionUuid: null });
    writeFileSync(join(wt, '.owner'), unbound);
    assert.deepEqual(rebindWorktreeOwnerOnTakeover(dir, '050-Infra-foo'), { action: 'unbound' });
    assert.equal(readFileSync(join(wt, '.owner'), 'utf8'), unbound, 'untouched');
    writeFileSync(join(wt, '.owner'), JSON.stringify({ sessionUuid: 'sess-A' }));
    const res = rebindWorktreeOwnerOnTakeover(dir, '050-Infra-foo', {
      now: () => new Date('2026-10-04T00:00:00Z'),
    });
    assert.deepEqual(res, { action: 'rebound', previous: 'sess-A' });
    assert.deepEqual(JSON.parse(readFileSync(join(wt, '.owner'), 'utf8')), {
      sessionUuid: null,
      takenOverFrom: 'sess-A',
      reboundAt: '2026-10-04T00:00:00.000Z',
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── plan 8131: the mail-request close-out claim — one owner, no projection ──────────────────────
const MAIL_FM = [
  'summary: "mail plan"',
  'stage: specced',
  'specReview: 9f8e7d6',
  'specReviewBy: opus',
  'mailRequests: m-1',
  'phase: mail-closeout',
  `mergeReceipt: '{"sha":"${'a'.repeat(40)}","branch":"worktree-8301-Coord-mail","landedAt":"2026-12-21T10:00:00.000Z"}'`,
];
const PLAIN_FM = [
  'summary: "plain"',
  'stage: specced',
  'specReview: 9f8e7d6',
  'specReviewBy: opus',
];
const noMint = { mintSessionNumber: () => 77 };
const originTree = (dir) =>
  execFileSync('git', ['-C', dir, 'ls-tree', '-r', '--name-only', 'origin/master'], {
    encoding: 'utf8',
  });

test('plan 8131: acquire --closeout takes the ref-CAS claim without projecting; a second session loses; release frees it', () => {
  const r = makeBareOrigin();
  let coordDir;
  try {
    coordDir = seedPlanViaCoordCheckoutSim(r.dir, 'ready', '8301-Coord-mail.md', MAIL_FM);
    const treeBefore = originTree(r.dir);
    const won = withCoordIdentityEnv({ COORD_SESSION_ID: 'mail-owner-a' }, () =>
      doAcquire(r.dir, '8301', { closeout: true }, noMint),
    );
    assert.equal(won.won, true);
    assert.equal(won.closeout, true);
    assert.equal(won.projected, false);
    assert.equal(won.slug, '8301-Coord-mail', 'slug defaults to the plan basename');
    assert.equal(won.path, 'docs/superpowers/plans/ready/8301-Coord-mail.md');
    assert.match(r.lsClaims(), /claims\/8301/);
    // No projection: origin/master is untouched — the plan stays in ready/ with its phase, no
    // in-progress/ move, no board row, no session entry.
    execFileSync('git', ['-C', r.dir, 'fetch', '-q', 'origin', 'master']);
    assert.equal(originTree(r.dir), treeBefore);
    // A second session's close-out claim is a clean loss.
    const lost = withCoordIdentityEnv({ COORD_SESSION_ID: 'mail-owner-b' }, () =>
      doAcquire(r.dir, '8301', { closeout: true }, noMint),
    );
    assert.equal(lost.won, false);
    assert.equal(lost.holder.sessionUuid, 'mail-owner-a');
    // Release by the owner frees it; then another session can take it.
    const rel = releaseClaim(r.dir, '8301', { sessionUuid: 'mail-owner-a' });
    assert.equal(rel.released, true);
    const next = withCoordIdentityEnv({ COORD_SESSION_ID: 'mail-owner-b' }, () =>
      doAcquire(r.dir, '8301', { closeout: true }, noMint),
    );
    assert.equal(next.won, true);
  } finally {
    if (coordDir) rmSync(coordDir, { recursive: true, force: true });
    r.cleanup();
  }
});

test('plan 8131: an ordinary acquire of a mail-closeout plan is refused, pointing at the close-out driver, before any ref', () => {
  const r = makeBareOrigin();
  let coordDir;
  try {
    coordDir = seedPlanViaCoordCheckoutSim(r.dir, 'ready', '8302-Coord-mail.md', MAIL_FM);
    for (const flags of [
      { slug: '8302-Coord-mail' },
      { slug: '8302-Coord-mail', 'lock-only': true },
    ])
      assert.throws(
        () => doAcquire(r.dir, '8302', flags, noMint),
        /mail-closeout phase[\s\S]*project mail close-out command \(plan 8302\)/,
      );
    assert.doesNotMatch(r.lsClaims(), /claims\/8302/);
  } finally {
    if (coordDir) rmSync(coordDir, { recursive: true, force: true });
    r.cleanup();
  }
});

test('plan 8131: --closeout on a plan NOT in the phase is refused, and never combines with --resume/--lock-only', () => {
  const r = makeBareOrigin();
  let coordDir;
  try {
    coordDir = seedPlanViaCoordCheckoutSim(r.dir, 'ready', '8303-Coord-plain.md', PLAIN_FM);
    assert.throws(
      () => doAcquire(r.dir, '8303', { closeout: true }, noMint),
      /--closeout claims only a plan in the mail-closeout phase/,
    );
    for (const flag of ['resume', 'lock-only', 'resume-projection'])
      assert.throws(
        () => doAcquire(r.dir, '8303', { closeout: true, [flag]: true }, noMint),
        new RegExp(`--closeout cannot be combined with --${flag}`),
      );
    assert.throws(
      () => doAcquire(r.dir, '8303', { closeout: true, slug: 'wrong-slug' }, noMint),
      /must begin with the plan id "8303-"/,
    );
    assert.doesNotMatch(r.lsClaims(), /claims\/8303/);
  } finally {
    if (coordDir) rmSync(coordDir, { recursive: true, force: true });
    r.cleanup();
  }
});

test('plan 8131: a batch with a mail-closeout member is refused before any ref', () => {
  const r = makeBareOrigin();
  const dirs = [];
  try {
    const body = (fm, name) => ['---', ...fm, '---', '', `# ${name}`, ''].join('\n');
    dirs.push(
      pushConfigAndPlansViaCoordCheckoutSim(r.dir, {}, [
        { folder: 'ready', basename: '8304-Coord-mail.md', bodyText: body(MAIL_FM, '8304') },
        { folder: 'ready', basename: '8305-Coord-plain.md', bodyText: body(PLAIN_FM, '8305') },
      ]),
    );
    assert.throws(
      () => doAcquireBatch(r.dir, ['8304', '8305'], { slug: 'batch-mail' }),
      /claim-plan batch: plan 8304 is in the mail-closeout phase/,
    );
    assert.doesNotMatch(r.lsClaims(), /claims\//);
  } finally {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    r.cleanup();
  }
});

// plan 8457 D6: a local claim says what the cloud can take, and never refuses.
test('8457: claimCloudNotice speaks in three cases on the operator machine and never in a cloud session', () => {
  const fm = (lines) => `---\nstage: specced\n${lines}\n---\n\n# x\n`;
  const local = { cloudSession: false };
  const cases = {
    cloud: fm('cloudExec: true\ncloudEnv: browser'),
    leg: fm('cloudExec: false\ncloudExecRestore: true'),
    yes: fm('cloudExec: false\ncloudExecRubric: [6-yes]'),
  };
  assert.match(claimCloudNotice('900', cases.cloud, local), /cloudExec: true/);
  assert.match(claimCloudNotice('900', cases.cloud, local), /page visits and model reads/);
  const leg = claimCloudNotice('900', cases.leg, local);
  assert.match(leg, /only the part its banner names/);
  assert.match(leg, /move-plan\.mjs 900 ready/);
  assert.match(leg, /stamp-cloud-exec\.mjs 900 true --env/);
  assert.match(claimCloudNotice('900', cases.yes, local), /operator's yes/);
  for (const body of Object.values(cases)) {
    assert.equal(claimCloudNotice('900', body, local).includes('\n'), false, 'one line');
    assert.equal(claimCloudNotice('900', body, { cloudSession: true }), null);
  }
  for (const body of [
    fm('cloudExec: false\ncloudExecRubric: [1, 6-yes]'),
    fm('cloudExec: false'),
    fm('summary: x'),
    null,
  ])
    assert.equal(claimCloudNotice('900', body, local), null);
});

test('drafts cannot be claimed even for a resume', (t) => {
  const { dir, cleanup } = makeBareOrigin();
  t.after(cleanup);
  seedPlan(dir, 'drafts', '453-x.md');
  for (const includeInProgress of [false, true])
    assert.throws(() => activePathFor(ioFromDir(dir), '453', { includeInProgress }), {
      code: 'PLAN_DRAFT',
      message: /still being discussed.*pending-approval/,
    });
});

for (const mode of ['normal', 'lock-only', 'batch']) {
  test('draft claim refuses ' + mode + ' before acquiring a lock or allocating a session', (t) => {
    const repo = makeRepoWithPlans([
      { basename: '452-Infra-ready.md' },
      { basename: '453-Infra-draft.md', folder: 'drafts', stage: 'stub' },
    ]);
    t.after(() => repo.cleanup());
    const previous = process.env.COORD_MAIN_DIR;
    process.env.COORD_MAIN_DIR = repo.dir;
    t.after(() => {
      if (previous === undefined) delete process.env.COORD_MAIN_DIR;
      else process.env.COORD_MAIN_DIR = previous;
    });
    if (mode !== 'normal') seedPlanStore(repo.dir);
    const acquire = () =>
      mode === 'batch'
        ? doAcquireBatch(repo.dir, ['452', '453'], { slug: 'batch-discussion' })
        : doAcquire(repo.dir, '453', {
            slug: '453-Infra-draft',
            'lock-only': mode === 'lock-only',
          });
    assert.throws(acquire, {
      code: 'PLAN_DRAFT',
      message: /453 is still being discussed.*move-plan\.mjs 453 pending-approval/,
    });
    assert.equal(repo.lsClaims().trim(), '');
    assert.equal(git(repo.dir, ['ls-remote', 'origin', coordRef('session-counter')]).trim(), '');
  });
}

// ─── plan 9608: a cloud drain claims only the plans of its own builder ───────

const BUILDER_NOTES = '## Execution notes for the drain\n\n- E1. Do it.';
const OPUS = { 'model-id': 'claude-opus-5-6', 'dispatch-mode': 'cloud-drain' };
const SONNET = { 'model-id': 'claude-sonnet-5-6', 'dispatch-mode': 'cloud-drain' };

// 9501 and 9502 are Sonnet plans, 9503 is an Opus one. `push(path, edit)` changes a file on origin.
function builderRepo(split = true) {
  const r = makeRepoWithPlans([
    { basename: '9501-Infra-a.md', spendClass: 'code-change', bodyExtra: BUILDER_NOTES },
    { basename: '9502-Infra-b.md', spendClass: 'code-change', bodyExtra: BUILDER_NOTES },
    { basename: '9503-Infra-c.md' },
  ]);
  const push = (path, edit) => {
    const abs = join(r.dir, ...path.split('/'));
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, edit(existsSync(abs) ? readFileSync(abs, 'utf8') : ''));
    r.g('add', '--', path);
    r.g('commit', '-qm', `edit ${path}`);
    r.g('push', '-q', 'origin', 'HEAD:master');
  };
  push('scripts/routine-master.json', () => JSON.stringify({ cloudBuilderSplit: split }));
  const onOrigin = (path) => {
    r.g('fetch', '-q', 'origin', 'master');
    return r.g('ls-tree', '-r', '--name-only', 'origin/master').split('\n').includes(path);
  };
  return { ...r, push, onOrigin };
}
const readyPath = (name) => `docs/superpowers/plans/ready/${name}.md`;
const dropNotes = (text) => text.replace(BUILDER_NOTES, '');
const acquire = (r, name, flags, deps) => doAcquire(r.dir, name, { slug: name, ...flags }, deps);
const held = (r, id) => planStatus(r.dir, id).held;

test('plan 9608: with the switch on, the wrong cloud drain is refused before any claim, the right one wins', () => {
  const r = builderRepo();
  try {
    assert.throws(() => acquire(r, '9501-Infra-a', OPUS), /built by the Sonnet drains/);
    assert.throws(() => acquire(r, '9503-Infra-c', SONNET), /built by the Opus drains/);
    assert.throws(
      () => acquire(r, '9501-Infra-a', { 'dispatch-mode': 'cloud-drain' }),
      /names neither an Opus nor a Sonnet model/,
    );
    assert.equal(held(r, '9501') || held(r, '9503'), false);

    const won = acquire(r, '9501-Infra-a', SONNET);
    assert.equal(won.projected, true);
    const notice = claimDoctrineNotice(won);
    assert.match(notice, /SONNET BUILDER/);
    assert.doesNotMatch(notice, /an Opus session decides|hand the whole plan/);
    assert.match(claimDoctrineNotice(acquire(r, '9503-Infra-c', OPUS)), /CLAUDE lane/);
  } finally {
    r.cleanup();
  }
});

test('plan 9608: local claims, and every claim before the switch, keep their contract', () => {
  const on = builderRepo();
  try {
    const won = acquire(on, '9501-Infra-a', {});
    assert.equal(won.won, true);
    assert.match(claimDoctrineNotice(won), /CLAUDE lane/);
  } finally {
    on.cleanup();
  }
  const off = builderRepo(false);
  try {
    assert.equal(acquire(off, '9501-Infra-a', OPUS).won, true);
    assert.throws(() => acquire(off, '9503-Infra-c', SONNET), /built by the Opus drains/);
  } finally {
    off.cleanup();
  }
});

test('plan 9608: a plan that changes hands between the check and the claim is refused and released', () => {
  const r = builderRepo();
  try {
    const mintSession = (dir) => {
      r.push(readyPath('9501-Infra-a'), dropNotes);
      return mintSessionNumber(dir);
    };
    assert.throws(
      () => acquire(r, '9501-Infra-a', SONNET, { mintSessionNumber: mintSession }),
      /built by the Opus drains/,
    );
    assert.equal(held(r, '9501'), false, 'no claim is left behind');
    assert.ok(r.onOrigin(readyPath('9501-Infra-a')), 'the plan is still in ready/');
  } finally {
    r.cleanup();
  }
});

test('plan 9608: the same change after the session entry went out still releases the claim', () => {
  const r = builderRepo();
  try {
    importPlanStore(r.dir, {
      ready: true,
      codeLandSha: r.g('rev-parse', 'HEAD').trim(),
      owner: 'fixture-builder-owner',
    });
    const plans = 'refs/heads/coord/plans';
    const tip = () => execFileSync('git', ['-C', r.origin, 'rev-parse', plans]).toString().trim();
    const before = tip();
    planStoreWrite(r.dir, {
      tool: 'fixture',
      message: 'drop the notes',
      mutate: (reader) => ({
        [readyPath('9501-Infra-a')]: dropNotes(reader.read(readyPath('9501-Infra-a'))),
      }),
    });
    const changed = tip();
    const move = (to) => execFileSync('git', ['-C', r.origin, 'update-ref', plans, to]);
    move(before);
    // Origin takes the session entry, and only then does the plan change.
    writeFileSync(
      join(r.origin, 'hooks', 'post-receive'),
      `#!/bin/sh\nwhile read old new ref; do\nif [ "$ref" = "refs/heads/master" ]; then git update-ref ${plans} ${changed}; fi\ndone\n`,
      { mode: 0o755 },
    );
    withCoordIdentityEnv({ COORD_SESSION_ID: 'fixture-builder-owner' }, () => {
      assert.throws(
        () => acquire(r, '9501-Infra-a', SONNET),
        (e) => /built by the Opus drains/.test(e.message) && !e.projectionPartial,
      );
    });
    assert.equal(tip(), changed, 'the plan store was not written');
    assert.equal(held(r, '9501'), false);
  } finally {
    r.cleanup();
  }
});

test('plan 9608: a train is claimed only when every member has the session builder, and never in part', () => {
  const r = builderRepo();
  const slug = 'batch-2027-01-01-x';
  const batch = (ids, flags, deps) => doAcquireBatch(r.dir, ids, { slug, ...flags }, deps);
  const none = () => assert.ok(!['9501', '9502', '9503'].some((id) => held(r, id)));
  try {
    assert.throws(() => batch(['9501', '9503'], OPUS), /spans both[\s\S]*9501 Sonnet, 9503 Opus/);
    assert.throws(() => batch(['9501', '9502'], OPUS), /built by the Sonnet drains/);
    none();
    const mintSession = (dir) => {
      r.push(readyPath('9502-Infra-b'), dropNotes);
      return mintSessionNumber(dir);
    };
    assert.throws(
      () => batch(['9501', '9502'], SONNET, { mintSessionNumber: mintSession }),
      /spans both/,
    );
    none();
    assert.ok(r.onOrigin(readyPath('9501-Infra-a')));
    r.push(readyPath('9502-Infra-b'), (t) => `${t}\n${BUILDER_NOTES}\n`);
    assert.equal(batch(['9501', '9502'], SONNET).projected, true);
  } finally {
    r.cleanup();
  }
});

test('plan 9608: a returned train is taken up whole by Opus, and a later derail takes the member off the others', () => {
  const r = builderRepo();
  const slug = 'batch-2027-01-01-back';
  const line = (ids) => `cloudBuilderTrain: ${slug} ${ids} worktree-${slug}@${'d'.repeat(40)}`;
  const stamp = (ids) => (t) =>
    t.replace('stage: specced', `stage: specced\ncloudBuilder: opus\n${line(ids)}`);
  const ids = ['9501', '9502', '9503'];
  try {
    for (const name of ['9501-Infra-a', '9502-Infra-b', '9503-Infra-c'])
      r.push(readyPath(name), stamp(ids.join()));
    const batch = (members, flags = OPUS) => doAcquireBatch(r.dir, members, { slug, ...flags });
    assert.throws(() => acquire(r, '9501-Infra-a', OPUS), /came back with the whole train/);
    for (const flags of [{}, { 'override-batch-solo': 'the operator said so' }])
      assert.throws(() => acquire(r, '9501-Infra-a', flags), /came back with the whole train/);
    assert.throws(() => batch(['9501', '9502']), /whole or not at all/);
    assert.throws(() => batch(ids, SONNET), /built by the Opus drains/);
    assert.ok(!ids.some((id) => held(r, id)));

    withCoordIdentityEnv({ COORD_SESSION_ID: 'fixture-builder-owner' }, () => {
      assert.equal(batch(ids).projected, true);
      assert.equal(doDerail(r.dir, '9503').released.released, true);
    });
    r.g('fetch', '-q', 'origin', 'master');
    const text = (name) =>
      r.g('show', `origin/master:docs/superpowers/plans/in-progress/${name}.md`);
    for (const name of ['9501-Infra-a', '9502-Infra-b'])
      assert.ok(text(name).includes(line('9501,9502')), name);
    assert.doesNotMatch(text('9503-Infra-c'), /cloudBuilderTrain/);
    assert.match(text('9503-Infra-c'), /cloudBuilder: opus/);
  } finally {
    r.cleanup();
  }
});
