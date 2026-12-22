// Plan 5687: these cases are deliberately not push-paired because of their cost; they run in the daily full-suite pass.
// New test file justification: isolate slow fixture-repo cases that the paired file cannot host within its 60-second push budget.
import { scrubGitRepoSelectors } from './child-env.mjs';
// scripts/claim-plan.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { rmSync, writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  acquireRef,
  readHolder,
  readClaimRefTip,
  releaseOwnClaimRef,
  planStatus,
  mintSessionNumber,
  doAcquire,
  doAcquireBatch,
  doDerail,
  projectClaim,
  activePathFor,
} from './claim-plan.mjs';
import { parseClaimMessage } from './claim-plan-lib.mjs';
import { claimRef } from './coord-refs.mjs';
import { acquireAll, batchMembersFromClaims, readLease } from './ref-lease.mjs';
import { cellsOf } from './board-lib.mjs';
import { releaseClaim } from './release-claim.mjs';
import { editClaimHolderError } from './edit-plan.mjs';
import { claimHolderError } from './move-plan.mjs';
import { ioFromDir } from './tree-io.mjs';
// front-door-ok: fixture activation uses the documented public
import { importPlanStore, readPlanSnapshot } from './plan-store-ref.mjs';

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

const CLAIM_PLAN_CLI = fileURLToPath(new URL('./claim-plan.mjs', import.meta.url));

test('plan-store batch resumes one support publication and activates every member atomically', () => {
  const r = makeRepoWithPlans([
    { basename: '9501-Infra-first.md' },
    { basename: '9502-Infra-second.md' },
  ]);
  try {
    importPlanStore(r.dir, {
      ready: true,
      codeLandSha: r.g('rev-parse', 'HEAD').trim(),
      owner: 'fixture-batch-owner',
    });
    const hook = join(r.origin, 'hooks', 'pre-receive');
    writeFileSync(
      hook,
      '#!/bin/sh\nwhile read old new ref; do\nif [ "$ref" = "refs/heads/coord/plans" ]; then echo "fixture plans refusal" >&2; exit 1; fi\ndone\n',
      { mode: 0o755 },
    );
    withCoordIdentityEnv({ COORD_SESSION_ID: 'fixture-batch-owner' }, () => {
      const ids = ['9501', '9502'],
        slug = 'batch-2026-10-28-ref-recovery';
      assert.throws(
        () => doAcquireBatch(r.dir, ids, { slug, host: 'H', date: '2026-10-28' }),
        (error) => error.projectionPartial === true,
      );
      const pending = readPlanSnapshot(r.dir);
      for (const id of ids) {
        assert.equal(pending.readPlan(id).statusFolder, 'ready');
        assert.equal(
          parseClaimMessage(readHolder(r.dir, id).body).sessionUuid,
          'fixture-batch-owner',
        );
      }
      // plan 5741 task 4: the batch line lives on each member's claim, written by the claim itself.
      const claimsBefore = ids.map((id) => readLease(r.dir, id).sha);
      for (const id of ids) assert.equal(readLease(r.dir, id).fields.batch, slug);
      const sessions = pending.io
        .list('docs/handoff/sessions', { recursive: true })
        .filter((p) => p.endsWith('.md'));
      assert.equal(sessions.length, 1);
      rmSync(hook);
      const result = doAcquireBatch(r.dir, ids, { slug, 'resume-projection': true });
      assert.equal(result.projected, true);
      const done = readPlanSnapshot(r.dir);
      for (const id of ids) assert.equal(done.readPlan(id).statusFolder, 'in-progress');
      assert.deepEqual(
        ids.map((id) => readLease(r.dir, id).sha),
        claimsBefore,
        'resume keeps the original member claims (no re-claim)',
      );
      assert.deepEqual(batchMembersFromClaims(r.dir, slug), ids);
      assert.deepEqual(
        done.io.list('docs/handoff/sessions', { recursive: true }).filter((p) => p.endsWith('.md')),
        sessions,
      );
      writeFileSync(
        hook,
        '#!/bin/sh\nwhile read old new ref; do\nif [ "$ref" = "refs/heads/master" ]; then echo "fixture support refusal" >&2; exit 1; fi\ndone\n',
        { mode: 0o755 },
      );
      // plan 5741 task 4: a derail that leaves a survivor writes no support doc (there is no
      // manifest to rewrite), so a master that refuses every push does not stop it.
      doDerail(r.dir, '9501');
      rmSync(hook);
      const derailed = readPlanSnapshot(r.dir);
      assert.doesNotMatch(derailed.io.read('docs/handoff/board.md'), /\| 9501-Infra-first \|/);
      assert.deepEqual(batchMembersFromClaims(r.dir, slug), ['9502']);
      assert.equal(readHolder(r.dir, '9501'), null);
      assert.ok(readHolder(r.dir, '9502'), 'the other member retains its claim');
    });
  } finally {
    r.cleanup();
  }
});

test('plan-store claim resumes its session-first partial publication without releasing ownership or duplicating the session', () => {
  const r = makeRepoWithPlan({ full: true });
  try {
    importPlanStore(r.dir, {
      ready: true,
      codeLandSha: r.g('rev-parse', 'HEAD').trim(),
      owner: 'fixture-owner',
    });
    const hook = join(r.origin, 'hooks', 'pre-receive');
    writeFileSync(
      hook,
      '#!/bin/sh\nwhile read old new ref; do\n  if [ "$ref" = "refs/heads/coord/plans" ]; then echo "fixture refuses plans publication" >&2; exit 1; fi\ndone\n',
      { mode: 0o755 },
    );
    withCoordIdentityEnv({ COORD_SESSION_ID: 'fixture-owner' }, () => {
      assert.throws(
        () =>
          doAcquire(r.dir, '050-Infra-foo', {
            slug: '050-Infra-foo',
            host: 'H',
            date: '2026-10-28',
          }),
        (error) => error.projectionPartial === true && /retained/.test(error.message),
      );
      assert.equal(parseClaimMessage(readHolder(r.dir, '050').body).sessionUuid, 'fixture-owner');
      const pending = readPlanSnapshot(r.dir);
      assert.equal(pending.readPlan('050').statusFolder, 'ready');
      const sessions = pending.io
        .list('docs/handoff/sessions', { recursive: true })
        .filter((p) => /session-\d+\.md$/.test(p));
      assert.equal(sessions.length, 1);
      assert.match(pending.io.read(sessions[0]), /Claim-Projection:/);
      rmSync(hook);
      const resumed = doAcquire(r.dir, '050-Infra-foo', {
        slug: '050-Infra-foo',
        'resume-projection': true,
      });
      assert.equal(resumed.projected, true);
      assert.equal(resumed.sessionNum, 1);
      const done = readPlanSnapshot(r.dir);
      assert.equal(done.readPlan('050').statusFolder, 'in-progress');
      assert.match(done.io.read('docs/handoff/board.md'), /🔄 ACTIVE/);
      assert.deepEqual(
        done.io
          .list('docs/handoff/sessions', { recursive: true })
          .filter((p) => /session-\d+\.md$/.test(p)),
        sessions,
      );
      assert.equal(
        r
          .g('log', 'origin/master', '--format=%s')
          .split('\n')
          .filter((s) => /project 050-Infra-foo/.test(s)).length,
        1,
      );
    });
  } finally {
    r.cleanup();
  }
});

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

// plan 3756: a claim ref now lives in the branch-shaped namespace, so tests that assert
// "plan <id> is held" build their pattern from the seam instead of pinning a literal.
const claimRx = (id) => new RegExp(claimRef(id).replace(/[/]/g, '\\/'));

test('codex parity identity: Claude-held claim is foreign to Codex status, edit, move, and release', () => {
  const r = makeBareOrigin();
  try {
    withCoordIdentityEnv({ CLAUDE_CODE_SESSION_ID: 'claude-owner' }, () => {
      assert.equal(
        doAcquire(r.dir, '9375-Coord-parity', {
          slug: '9375-Coord-parity',
          'lock-only': true,
        }).won,
        true,
      );
    });

    withCoordIdentityEnv(
      { CODEX_SESSION_ID: 'codex-other', CODEX_THREAD_ID: 'codex-other' },
      () => {
        const status = planStatus(r.dir, '9375');
        assert.equal(status.youAreHolder, false);
        assert.match(
          editClaimHolderError(status, { basename: '9375-Coord-parity.md' }),
          /another session/i,
        );
        assert.match(
          claimHolderError(status, { basename: '9375-Coord-parity.md' }),
          /refusing to move/i,
        );
        const released = releaseClaim(r.dir, '9375');
        assert.equal(released.released, false);
        assert.equal(released.reason, 'foreign');
      },
    );
    assert.match(r.lsClaims(), claimRx('9375'));
  } finally {
    withCoordIdentityEnv({ COORD_SESSION_ID: 'cleanup' }, () =>
      releaseClaim(r.dir, '9375', { force: true }),
    );
    r.cleanup();
  }
});

test('codex parity identity: Codex-held claim is self for status/edit/move/release and foreign to another identity', () => {
  const r = makeBareOrigin();
  try {
    const codexEnv = { CODEX_SESSION_ID: 'codex-tree', CODEX_THREAD_ID: 'codex-owner' };
    withCoordIdentityEnv(codexEnv, () => {
      assert.equal(
        doAcquire(r.dir, '9376-Coord-parity', {
          slug: '9376-Coord-parity',
          'lock-only': true,
        }).won,
        true,
      );
      const status = planStatus(r.dir, '9376');
      assert.equal(status.youAreHolder, true);
      assert.equal(editClaimHolderError(status, { basename: '9376-Coord-parity.md' }), null);
      assert.equal(claimHolderError(status, { basename: '9376-Coord-parity.md' }), null);
    });

    for (const foreignEnv of [
      { CLAUDE_CODE_SESSION_ID: 'claude-other' },
      { CODEX_SESSION_ID: 'codex-tree', CODEX_THREAD_ID: 'sibling-thread' },
    ])
      withCoordIdentityEnv(foreignEnv, () => {
        const status = planStatus(r.dir, '9376');
        assert.equal(status.youAreHolder, false);
        assert.match(
          editClaimHolderError(status, { basename: '9376-Coord-parity.md' }),
          /another session/i,
        );
        assert.match(
          claimHolderError(status, { basename: '9376-Coord-parity.md' }),
          /refusing to move/i,
        );
        assert.equal(releaseClaim(r.dir, '9376').reason, 'foreign');
      });

    withCoordIdentityEnv(codexEnv, () => {
      const released = releaseClaim(r.dir, '9376');
      assert.equal(released.released, true);
      assert.equal(released.reason, 'owner');
    });
  } finally {
    r.cleanup();
  }
});

test('codex parity identity: conflicts refuse before acquire and forced release', () => {
  const r = makeBareOrigin();
  const conflict = {
    CLAUDE_CODE_SESSION_ID: 'claude-owner',
    CODEX_SESSION_ID: 'codex-owner',
    CODEX_THREAD_ID: 'codex-owner',
  };
  try {
    withCoordIdentityEnv(conflict, () => {
      assert.throws(
        () =>
          doAcquire(r.dir, '9377-Coord-parity', {
            slug: '9377-Coord-parity',
            'lock-only': true,
          }),
        /Ambiguous coordination identity/,
      );
    });
    // plan 3756: a release leaves a tombstone rather than deleting the ref, so "released" is
    // asserted through planStatus (which reads the tip), never by the ref's absence.
    assert.equal(planStatus(r.dir, '9377').held, false);

    withCoordIdentityEnv({ CODEX_SESSION_ID: 'owner', CODEX_THREAD_ID: 'owner' }, () => {
      doAcquire(r.dir, '9378-Coord-parity', {
        slug: '9378-Coord-parity',
        'lock-only': true,
      });
    });
    withCoordIdentityEnv(conflict, () => {
      assert.throws(() => releaseClaim(r.dir, '9378', { force: true }), /Ambiguous/);
    });
    assert.match(r.lsClaims(), claimRx('9378'));
  } finally {
    withCoordIdentityEnv({ COORD_SESSION_ID: 'cleanup' }, () =>
      releaseClaim(r.dir, '9378', { force: true }),
    );
    r.cleanup();
  }
});

test('codex parity identity: explicit override resolves native conflict and headless remains anonymous', () => {
  const r = makeBareOrigin();
  try {
    withCoordIdentityEnv(
      {
        COORD_SESSION_ID: 'explicit-owner',
        CLAUDE_CODE_SESSION_ID: 'claude-different',
        CODEX_SESSION_ID: 'codex-different',
      },
      () => {
        doAcquire(r.dir, '9379-Coord-parity', {
          slug: '9379-Coord-parity',
          'lock-only': true,
        });
        assert.equal(planStatus(r.dir, '9379').youAreHolder, true);
        assert.equal(releaseClaim(r.dir, '9379').reason, 'owner');
      },
    );

    withCoordIdentityEnv({}, () => {
      doAcquire(r.dir, '9380-Coord-parity', {
        slug: '9380-Coord-parity',
        'lock-only': true,
      });
      assert.equal(planStatus(r.dir, '9380').youAreHolder, false);
      assert.equal(releaseClaim(r.dir, '9380').reason, 'foreign');
    });
    assert.match(r.lsClaims(), claimRx('9380'));
  } finally {
    withCoordIdentityEnv({ COORD_SESSION_ID: 'cleanup' }, () =>
      releaseClaim(r.dir, '9380', { force: true }),
    );
    r.cleanup();
  }
});

// ───────────── plan 3756: the tombstone round-trip ─────────────
// The property the whole namespace move rests on. Release stopped deleting the ref (the
// proxy 403s deletes by verb), so a released claim is a ref pointing at a tombstone — and
// the plan-368 CAS, which read "the ref exists" as "someone holds it", would otherwise make
// every plan claimable exactly once for the lifetime of the repo.

test('plan 3756: a released claim can be RE-acquired — the ref survives, the lock does not', () => {
  const { dir, lsClaims, cleanup } = makeBareOrigin();
  try {
    const first = acquireRef(dir, {
      planId: '365',
      message: 'claim plan=365\nsession=A\niso=I1\n',
    });
    assert.equal(first.won, true);
    assert.equal(releaseOwnClaimRef(dir, '365', first.sha, { reason: 'landed' }), true);

    // The ref is STILL THERE — that is the whole difference from a delete...
    assert.match(lsClaims(), claimRx('365'), 'the ref survives the release');
    // ...but nobody holds it.
    assert.equal(readHolder(dir, '365'), null, 'a tombstoned ref reads as unheld');

    const second = acquireRef(dir, {
      planId: '365',
      message: 'claim plan=365\nsession=B\niso=I2\n',
    });
    assert.equal(second.won, true, 'a re-claim of a released plan must WIN');
    assert.match(readHolder(dir, '365').body, /session=B/);
  } finally {
    cleanup();
  }
});

test('plan 3756: only ONE of two racing re-acquires over the same tombstone wins', () => {
  // The CAS still has to hold when the ref is a chain rather than a create. Both claimants
  // read the same tombstone tip and parent on it; the second push is non-ff and loses.
  const { dir, origin, cleanup } = makeBareOrigin();
  const dir2 = mkdtempSync(join(tmpdir(), 'claim-rival-'));
  try {
    const g2 = (...a) => execFileSync('git', ['-C', dir2, ...a], { encoding: 'utf8' });
    g2('init', '-q', '-b', 'master');
    g2('config', 'user.email', 't@t.t');
    g2('config', 'user.name', 'T');
    g2('config', 'commit.gpgsign', 'false');
    g2('remote', 'add', 'origin', origin);

    const first = acquireRef(dir, {
      planId: '365',
      message: 'claim plan=365\nsession=A\niso=I1\n',
    });
    releaseOwnClaimRef(dir, '365', first.sha, { reason: 'landed' });

    const a = acquireRef(dir, { planId: '365', message: 'claim plan=365\nsession=A2\niso=I2\n' });
    const b = acquireRef(dir2, { planId: '365', message: 'claim plan=365\nsession=B2\niso=I3\n' });
    assert.equal(a.won, true);
    assert.equal(b.won, false, 'the second re-acquire must LOSE, not double-claim');
    assert.equal(b.lost, true);
    assert.match(readHolder(dir, '365').body, /session=A2/);
  } finally {
    rmSync(dir2, { recursive: true, force: true });
    cleanup();
  }
});

test('mintSessionNumber: sequential mints are monotonic from 1', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    assert.equal(mintSessionNumber(dir), 1);
    assert.equal(mintSessionNumber(dir), 2);
    assert.equal(mintSessionNumber(dir), 3);
  } finally {
    cleanup();
  }
});

test('doAcquire --lock-only: winner gets won+sessionNum+claimSha; same-plan rival LOSES with holder', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    const won = doAcquire(dir, '368-Other-x', {
      slug: '368-Other-x',
      'lock-only': true,
      host: 'H1',
    });
    assert.equal(won.won, true);
    assert.equal(won.planId, '368');
    assert.equal(won.sessionNum, 1); // first mint
    assert.match(won.claimSha, /^[0-9a-f]{7,40}$/);
    assert.equal(won.projected, false);

    const lost = doAcquire(dir, '368-Other-x', {
      slug: '368-Other-x',
      'lock-only': true,
      host: 'H2',
    });
    assert.equal(lost.won, false);
    assert.equal(lost.planId, '368');
    assert.equal(lost.holder.host, 'H1'); // reports the FIRST winner as the holder
  } finally {
    cleanup();
  }
});

test('doAcquire: a winning claim for a DIFFERENT plan mints the next session number', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    assert.equal(doAcquire(dir, '368-x', { slug: '368-x', 'lock-only': true }).sessionNum, 1);
    assert.equal(doAcquire(dir, '369-x', { slug: '369-x', 'lock-only': true }).sessionNum, 2);
  } finally {
    cleanup();
  }
});

// --- plan 1627: execModel surfaced in the acquire result (the CLI's doctrine-block seat) ----

test('doAcquire: result carries execModel:fable from the plan frontmatter', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    seedPlanOnOrigin(dir, 'ready', '460-Infra-fable-plan.md', [
      'summary: "x"',
      'stage: specced',
      'specReview: abc1234',
      'execModel: fable',
    ]);
    const r = doAcquire(dir, '460-Infra-fable-plan', {
      slug: '460-Infra-fable-plan',
      'lock-only': true,
    });
    assert.equal(r.won, true);
    assert.equal(r.execModel, 'fable');
    assert.equal(r.dispatch, null, 'retired raw metadata carries no dispatch doctrine');
  } finally {
    cleanup();
  }
});

test('doAcquire: execModel is null with no resolvable plan file, "sonnet" when frontmatter says so', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    const noFile = doAcquire(dir, '461-x', { slug: '461-x', 'lock-only': true });
    assert.equal(noFile.execModel, null);
    assert.equal(noFile.frontmatterUnreadable, true); // read failed → the CLI's warn case
    seedPlanOnOrigin(dir, 'ready', '462-Infra-sonnet-plan.md', [
      'summary: "x"',
      'stage: specced',
      'specReview: abc1234',
      'execModel: sonnet',
    ]);
    const r = doAcquire(dir, '462-Infra-sonnet-plan', {
      slug: '462-Infra-sonnet-plan',
      'lock-only': true,
    });
    assert.equal(r.execModel, 'sonnet');
    assert.equal(r.dispatch, null, 'retired raw metadata carries no dispatch doctrine');
    assert.equal(r.frontmatterUnreadable, false);
  } finally {
    cleanup();
  }
});

test('doAcquire: readable frontmatter with NO execModel key -> execModel null but NOT frontmatterUnreadable (no crying wolf)', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    seedPlanOnOrigin(dir, 'ready', '463-Infra-keyless-plan.md', [
      'summary: "x"',
      'stage: specced',
      'specReview: abc1234',
    ]);
    const r = doAcquire(dir, '463-Infra-keyless-plan', {
      slug: '463-Infra-keyless-plan',
      'lock-only': true,
    });
    assert.equal(r.execModel, null);
    assert.equal(r.frontmatterUnreadable, false); // readable, key just absent → CLI stays silent
  } finally {
    cleanup();
  }
});

test('doAcquire: fenced frontmatter that fails to parse stage -> frontmatterUnreadable (malformed, not key-absent)', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    // A `---` fence is present but `stage:` parses empty — a fenced plan always carries
    // stage (plan 1292), so this shape means the frontmatter is malformed and the
    // execModel:null next to it cannot be trusted (review r3). specReview keeps Gate 2 open.
    seedPlanOnOrigin(dir, 'ready', '464-Infra-malformed-plan.md', [
      'summary: "x"',
      'specReview: abc1234',
    ]);
    const r = doAcquire(dir, '464-Infra-malformed-plan', {
      slug: '464-Infra-malformed-plan',
      'lock-only': true,
    });
    assert.equal(r.execModel, null);
    assert.equal(r.frontmatterUnreadable, true); // CLI warns instead of silently skipping the block
    assert.equal(r.dispatch, null, 'no dispatch verdict off an untrusted frontmatter');
  } finally {
    cleanup();
  }
});

// --- plan 4551: the claude lane's run-time dispatch verdict at acquire ------------------------

// seedPlanOnOrigin with a BODY below the frontmatter (the dispatch rule reads the body for
// "## Execution notes for the drain" and for coord spine paths).
function seedPlanWithBodyOnOrigin(dir, folder, basename, fmLines, bodyText) {
  const rel = `docs/superpowers/plans/${folder}/${basename}`;
  const abs = join(dir, ...rel.split('/'));
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, ['---', ...fmLines, '---', '', `# ${basename}`, '', bodyText, ''].join('\n'));
  execFileSync('git', ['-C', dir, 'add', '--', rel], { encoding: 'utf8' });
  execFileSync('git', ['-C', dir, 'commit', '-qm', `seed ${basename}`], { encoding: 'utf8' });
  execFileSync('git', ['-C', dir, 'push', '-q', 'origin', 'master'], { encoding: 'utf8' });
  return rel;
}

const NOTES = '## Execution notes for the drain\n\n- Every call is made; edit as written.';

test('doAcquire (plan 4551): a claude-lane plan carries its dispatch verdict — execution notes, no spine -> whole-plan-worker', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    seedPlanWithBodyOnOrigin(
      dir,
      'ready',
      '480-Infra-notes-plan.md',
      ['summary: "x"', 'stage: specced', 'specReview: abc1234', 'execModel: claude'],
      `Touches \`scripts/x.mjs\`.\n\n${NOTES}`,
    );
    const r = doAcquire(dir, '480-Infra-notes-plan', {
      slug: '480-Infra-notes-plan',
      'lock-only': true,
    });
    assert.equal(r.won, true);
    assert.equal(r.dispatch.mode, 'whole-plan-worker');
  } finally {
    cleanup();
  }
});

test('doAcquire (plan 4551): a spine plan WITH execution notes stays orchestrator-held (plan-1704 hard gate)', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    seedPlanWithBodyOnOrigin(
      dir,
      'ready',
      '481-Coord-spine-plan.md',
      ['summary: "x"', 'stage: specced', 'specReview: abc1234', 'execModel: claude'],
      `Edits \`scripts/coord/battery-lock.mjs\`.\n\n${NOTES}`,
    );
    const r = doAcquire(dir, '481-Coord-spine-plan', {
      slug: '481-Coord-spine-plan',
      'lock-only': true,
    });
    assert.equal(r.dispatch.mode, 'orchestrator-held');
    assert.match(r.dispatch.reason, /battery-lock\.mjs/);
  } finally {
    cleanup();
  }
});

test('doAcquire (plan 4551): an unstamped plan with no execution notes is claude-lane orchestrator-held; a sol plan carries no verdict', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    seedPlanWithBodyOnOrigin(
      dir,
      'ready',
      '482-Infra-plain-plan.md',
      ['summary: "x"', 'stage: specced', 'specReview: abc1234'],
      'Body with no notes.',
    );
    const plain = doAcquire(dir, '482-Infra-plain-plan', {
      slug: '482-Infra-plain-plan',
      'lock-only': true,
    });
    assert.equal(plain.dispatch.mode, 'orchestrator-held');
    seedPlanWithBodyOnOrigin(
      dir,
      'ready',
      '483-SOL-Infra-sol-plan.md',
      ['summary: "x"', 'stage: specced', 'specReview: abc1234', 'execModel: sol'],
      NOTES,
    );
    const sol = doAcquire(dir, '483-SOL-Infra-sol-plan', {
      slug: '483-SOL-Infra-sol-plan',
      'lock-only': true,
    });
    assert.equal(sol.execModel, 'sol');
    assert.equal(sol.dispatch, null);
  } finally {
    cleanup();
  }
});

test("plan 2395: Gate-2 read resolves via origin/master even when mainDir's own index is stale (post-move-plan state)", () => {
  const { dir, cleanup } = makeBareOrigin();
  let coordDir;
  try {
    coordDir = seedPlanViaCoordCheckoutSim(dir, 'ready', '470-Infra-stale-index.md', [
      'summary: "x"',
      'stage: specced',
      'specReview: abc1234',
      'execModel: fable',
    ]);

    // `dir`'s OWN index/working tree never saw the file — the OLD `git ls-files`-based
    // activePathFor(ioFromDir(dir), …) finds nothing here, which is exactly the bug (plan 2395).
    assert.throws(() => activePathFor(ioFromDir(dir), '470'), /no claimable plan file/);

    const r = doAcquire(dir, '470-Infra-stale-index', {
      slug: '470-Infra-stale-index',
      'lock-only': true,
    });
    assert.equal(r.won, true);
    assert.equal(r.execModel, 'fable');
    assert.equal(r.dispatch, null, 'retired raw metadata carries no dispatch doctrine');
    assert.equal(r.frontmatterUnreadable, false);
  } finally {
    if (coordDir) rmSync(coordDir, { recursive: true, force: true });
    cleanup();
  }
});

test('doAcquire loss-path: a throwing readHolder still returns a clean loss (no error)', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    doAcquire(dir, '368-x', { slug: '368-x', 'lock-only': true }); // winner holds the ref
    const lost = doAcquire(
      dir,
      '368-x',
      { slug: '368-x', 'lock-only': true },
      {
        readHolder: () => {
          throw new Error('transient git');
        },
      },
    );
    assert.equal(lost.won, false);
    assert.equal(lost.holder, null); // holder unknown, but still a clean loss
  } finally {
    cleanup();
  }
});

test('plan 872: doAcquire ACCEPTS a correctly-prefixed slug (the guard is not over-strict)', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    const won = doAcquire(dir, '869-UI-x', { slug: '869-UI-x', 'lock-only': true });
    assert.equal(won.won, true);
    assert.equal(won.planId, '869');
  } finally {
    cleanup();
  }
});

test('mintSessionNumber: picks up an existing counter value from origin', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  const { dir: dir2, cleanup: cleanup2 } = (() => {
    // a SECOND clone of the same origin sees the same counter
    const d = mkdtempSync(join(tmpdir(), 'claim-work2-'));
    const g = (...a) => execFileSync('git', ['-C', d, ...a], { encoding: 'utf8' });
    g('init', '-q', '-b', 'master');
    g('config', 'user.email', 't@t.t');
    g('config', 'user.name', 'T');
    g('config', 'commit.gpgsign', 'false');
    g('remote', 'add', 'origin', origin);
    return { dir: d, cleanup: () => rmSync(d, { recursive: true, force: true }) };
  })();
  try {
    assert.equal(mintSessionNumber(dir), 1);
    assert.equal(mintSessionNumber(dir), 2);
    // the other clone continues the same global sequence, not its own
    assert.equal(mintSessionNumber(dir2), 3);
  } finally {
    cleanup();
    cleanup2();
  }
});

// plan 2395: seedPlan only STAGES a file in `dir`'s own index/working tree — enough for the
// OLD `git ls-files`-based activePathFor, but not for Gate-2's origin/master-based
// resolution, which needs the plan actually committed AND pushed. Wraps seedPlan with
// exactly that for the doAcquire Gate-2 tests below.
function seedPlanOnOrigin(dir, folder, basename, fmLines) {
  const rel = seedPlan(dir, folder, basename, fmLines);
  execFileSync('git', ['-C', dir, 'commit', '-qm', `seed ${basename}`], { encoding: 'utf8' });
  execFileSync('git', ['-C', dir, 'push', '-q', 'origin', 'master'], { encoding: 'utf8' });
  return rel;
}

test('doAcquire: projects the WHOLE claim as ONE atomic commit on origin (plan 989 — no orphan window)', () => {
  const r = makeRepoWithPlan({ full: true });
  try {
    const res = doAcquire(r.dir, '050-Infra-foo', { slug: '050-Infra-foo', host: 'H' });
    assert.equal(res.won, true);
    assert.equal(res.projected, true);
    assert.match(r.lsClaims(), claimRx('050'), 'the claim ref is held');
    r.g('fetch', '-q', 'origin', 'master');
    // (a) the plan MOVED to in-progress/ on origin (ready/ gone)
    const tree = r.g('ls-tree', '-r', '--name-only', 'origin/master');
    assert.match(tree, /in-progress\/050-Infra-foo\.md/, 'plan landed in in-progress/');
    assert.doesNotMatch(tree, /ready\/050-Infra-foo\.md/, 'plan no longer in ready/');
    // (b) the board ACTIVE row, the repathed INDEX bullet, and the session entry ALL landed —
    const board = r.g('show', 'origin/master:docs/handoff/board.md');
    assert.match(board, /050-Infra-foo/);
    assert.match(board, /🔄 ACTIVE/);
    assert.equal(
      r.g('show', 'origin/master:docs/INDEX.md'),
      r.g('show', 'origin/master^:docs/INDEX.md'),
    );
    assert.match(tree, /docs\/handoff\/sessions\/.*session-\d/, 'session entry written');
    // (c) … in ONE commit (atomic — the half-pushed orphan window is gone)
    const subjects = r.g('log', 'origin/master', '--format=%s').trim().split('\n');
    assert.match(subjects[0], /chore\(claim\): project 050-Infra-foo/);
    assert.equal(
      subjects.filter((s) => /project 050-Infra-foo/.test(s)).length,
      1,
      'exactly one projection commit — flip+move+board+index+session are atomic',
    );
    // the plan body Status was flipped in that commit
    assert.match(
      r.g('show', 'origin/master:docs/superpowers/plans/in-progress/050-Infra-foo.md'),
      /🔄 IN PROGRESS/,
    );
  } finally {
    r.cleanup();
  }
});

// plan 4087 T4-A: the 2026-09-06 ledger incident
// (claim-plan-acquire-reports-projected-true-after-rejected-master-push). The spec-pass
// established the bug is NOT in coordLandCommit (which asserts push-reached-origin) but on
// projectClaim's OWN master push inside runClaimProjectionRetryLoop, which has no such
// verification — it only trusts `git push`'s exit code. This reproduces with a REAL rejected
// push (a bare-origin pre-receive hook that permanently declines refs/heads/master, distinct
// from a self-healing non-ff race the retry loop exists to survive) rather than a fake
// projectClaim, because a fake that merely throws already proves nothing (see the adjacent
// "a throwing projectClaim RELEASES the just-won ref" test above) — the open question is
// whether the REAL projection path can ever return success after a push the remote refused.
// VERDICT (2026-09-22): DID NOT REPRODUCE. This test PASSES on the code it was written
// against — a rejected master push makes doAcquire throw, release the claim ref, and leave
// the plan in ready/. The ledger line is retired as ALREADY-FIXED and this test is kept as
// the standing proof. The other shape — a push whose transport reports SUCCESS while origin
// silently did not update — is covered by the plan-4249 pushurl-decoy test further down (plan
// 5400 Phase 2 step B: the projection is a coordWrite now, whose post-push verify throws
// `pushUnverified`).
test('plan 4087 T4-A: a REJECTED master push never reports projected:true (ledger line does NOT reproduce)', () => {
  const r = makeRepoWithPlan({ full: true });
  try {
    // A pre-receive hook that unconditionally rejects any update to refs/heads/master —
    // simulating a permanently-rejected master push (branch protection / policy decline).
    // The claim-ref push (refs/heads/coord/claims/<id>) targets a different ref and is
    // untouched, so acquireRef still wins cleanly; only the projection's master push dies.
    const hooksDir = join(r.origin, 'hooks');
    mkdirSync(hooksDir, { recursive: true });
    writeFileSync(
      join(hooksDir, 'pre-receive'),
      [
        '#!/bin/sh',
        'while read oldrev newrev refname; do',
        '  case "$refname" in',
        '    refs/heads/master) echo "rejected by policy" >&2; exit 1 ;;',
        '  esac',
        'done',
        'exit 0',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    let threw = null;
    let result;
    try {
      result = doAcquire(r.dir, '050-Infra-foo', { slug: '050-Infra-foo', host: 'H' });
    } catch (e) {
      threw = e;
    }
    // CORRECT behaviour, asserted so this test fails now (reproduction) and turns green once
    // the fix lands: doAcquire must never report a projection as landed when the remote
    // rejected the master push that was supposed to carry it.
    assert.ok(
      threw,
      `doAcquire must throw when the master projection push is rejected by the remote — ` +
        `instead it returned ${JSON.stringify(result)}`,
    );
    // The claim ref must be RELEASED on this failure path (doAcquire's own rollback
    // contract) — a leaked ref would strand the plan as claimed with no visible claim and
    // no projection to show for it. Under tombstone release (plan 3756) the ref still
    // EXISTS on origin (a raw ls-remote match is not the right check) — `readHolder` is the
    // seam that filters a tombstone out, so a null result here is what "released" means.
    assert.equal(readHolder(r.dir, '050'), null, 'a failed projection must release the claim ref');
    // The plan must still be in ready/ on origin — nothing landed.
    const tree = r.g('ls-tree', '-r', '--name-only', 'origin/master');
    assert.match(tree, /ready\/050-Infra-foo\.md/, 'plan never moved on origin');
    assert.doesNotMatch(
      tree,
      /in-progress\/050-Infra-foo\.md/,
      'plan never landed in in-progress/',
    );
  } finally {
    r.cleanup();
  }
});

// --- plan 2460 Phase 2: executor-provenance stamp threaded end-to-end ---------

test('doAcquire: --model-id/--dispatch-mode land in the board cell AND the session stub (Executor line right after Host)', () => {
  const r = makeRepoWithPlan({ full: true });
  try {
    const res = doAcquire(r.dir, '050-Infra-foo', {
      slug: '050-Infra-foo',
      host: 'H',
      'model-id': 'claude-opus-5',
      'dispatch-mode': 'orchestrate-worker',
    });
    assert.equal(res.won, true);
    assert.equal(res.modelId, 'claude-opus-5');
    assert.equal(res.dispatchMode, 'orchestrate-worker');

    r.g('fetch', '-q', 'origin', 'master');
    const board = r.g('show', 'origin/master:docs/handoff/board.md');
    assert.match(board, /exec=`orchestrate-worker` model=`claude-opus-5`/);

    const tree = r.g('ls-tree', '-r', '--name-only', 'origin/master');
    const sessionFile = tree
      .split('\n')
      .find((p) => /docs\/handoff\/sessions\/.*session-\d/.test(p));
    const stub = r.g('show', `origin/master:${sessionFile}`);
    const lines = stub.split('\n');
    const hostIdx = lines.findIndex((l) => l.startsWith('**Host:**'));
    assert.ok(hostIdx >= 0, 'stub carries a Host line');
    assert.equal(
      lines[hostIdx + 1],
      '**Executor:** `orchestrate-worker` · model `claude-opus-5`',
      'the Executor line lands immediately after Host',
    );
  } finally {
    r.cleanup();
  }
});

test('doAcquire: omitting --model-id/--dispatch-mode still stamps an explicit interactive/unlabeled arm', () => {
  const r = makeRepoWithPlan({ full: true });
  try {
    const res = doAcquire(r.dir, '050-Infra-foo', { slug: '050-Infra-foo', host: 'H' });
    assert.equal(res.modelId, 'unlabeled');
    assert.equal(res.dispatchMode, 'interactive');
    r.g('fetch', '-q', 'origin', 'master');
    const board = r.g('show', 'origin/master:docs/handoff/board.md');
    assert.match(board, /exec=`interactive` model=`unlabeled`/);
    const tree = r.g('ls-tree', '-r', '--name-only', 'origin/master');
    const sessionFile = tree
      .split('\n')
      .find((p) => /docs\/handoff\/sessions\/.*session-\d/.test(p));
    const stub = r.g('show', `origin/master:${sessionFile}`);
    assert.match(stub, /\*\*Executor:\*\* `interactive` · model `unlabeled`/);
  } finally {
    r.cleanup();
  }
});

// plan 2844 review [6dd84a]/[d69c41]/[0c6427]: the shapes a TYPO actually produces. parseFlags
// sets the `date` key with `undefined` when the flag runs off the end of argv, and with `''` for
// `--date=`; the original `flags.date || <today>` fallback swallowed both into today's date, so
// the validator above never saw them and a malformed request silently succeeded against the
// wrong date. Absent-vs-present-but-valueless is `'date' in flags`, never falsiness.
for (const [label, date] of [
  ['valueless (--date at end of argv)', undefined],
  ['explicitly empty (--date=)', ''],
]) {
  test(`doAcquire: a ${label} --date is REFUSED, not defaulted to today`, () => {
    const r = makeRepoWithPlan({ full: true });
    try {
      assert.throws(
        () => doAcquire(r.dir, '050-Infra-foo', { slug: '050-Infra-foo', host: 'H', date }),
        /must be YYYY-MM-DD/,
      );
      assert.doesNotMatch(r.lsClaims(), claimRx('050'), 'no ref was left held after the throw');
    } finally {
      r.cleanup();
    }
  });
}

test('doAcquire: an ABSENT --date still falls back to today (the plan-2844 Task 1 carve-out)', () => {
  const r = makeRepoWithPlan({ full: true });
  try {
    const res = doAcquire(r.dir, '050-Infra-foo', { slug: '050-Infra-foo', host: 'H' });
    assert.equal(res.won, true);
    r.g('fetch', '-q', 'origin', 'master');
    const tree = r.g('ls-tree', '-r', '--name-only', 'origin/master');
    assert.match(tree, /docs\/handoff\/sessions\/\d{4}-\d{2}-\d{2}-session-\d+\.md/);
  } finally {
    r.cleanup();
  }
});

test('doAcquire: a well-formed --date is accepted and used verbatim for the session entry', () => {
  const r = makeRepoWithPlan({ full: true });
  try {
    const res = doAcquire(r.dir, '050-Infra-foo', {
      slug: '050-Infra-foo',
      host: 'H',
      date: '2026-08-04',
    });
    assert.equal(res.won, true);
    r.g('fetch', '-q', 'origin', 'master');
    const tree = r.g('ls-tree', '-r', '--name-only', 'origin/master');
    assert.match(tree, /docs\/handoff\/sessions\/2026-08-04-session-\d+\.md/);
  } finally {
    r.cleanup();
  }
});

// --- plan 2353: `acquire --resume` projects a TAKEOVER ------------------------
// The gap this closes: before --resume, `acquire` on an in-progress plan won the ref-CAS and
// then rolled it back (unresolvable path), so a takeover's only route was `--lock-only` + a
// hand-rolled projection — and the session-entry file it must create has NO sanctioned writer
// (coord-edit refuses untracked paths; the plan-1279 pre-commit guard blocks a hand commit).

test('plan 2353: acquire --resume projects an in-progress plan WITHOUT moving it (board + session entry + takeover note, ONE commit)', () => {
  const r = makeRepoWithPlan({ folder: 'in-progress', full: true });
  try {
    const res = doAcquire(r.dir, '050-Infra-foo', {
      slug: '050-Infra-foo',
      host: 'H',
      resume: true,
    });
    assert.equal(res.won, true);
    assert.equal(res.projected, true);
    assert.equal(res.resumed, true, 'the projection reports it took the resume path');
    r.g('fetch', '-q', 'origin', 'master');
    const tree = r.g('ls-tree', '-r', '--name-only', 'origin/master');
    // (a) the plan STAYED in in-progress/ — no move, and critically no `git mv x x` crash
    assert.match(tree, /in-progress\/050-Infra-foo\.md/, 'plan still in in-progress/');
    // (b) the session-entry stub — the ONE artifact a takeover previously could not write
    assert.match(tree, /docs\/handoff\/sessions\/.*session-\d/, 'session entry written');
    // (c) board ACTIVE row + a Status carrying the takeover audit line
    const board = r.g('show', 'origin/master:docs/handoff/board.md');
    assert.match(board, /050-Infra-foo/);
    assert.match(board, /🔄 ACTIVE/);
    const body = r.g('show', 'origin/master:docs/superpowers/plans/in-progress/050-Infra-foo.md');
    assert.match(body, /🔄 IN PROGRESS/);
    assert.match(body, /\*\*Takeover:\*\*/, 'the takeover is recorded in the plan body');
    assert.match(body, /acquire --resume/);
    // (d) still exactly ONE projection commit — atomicity is not weakened by the resume path
    const subjects = r.g('log', 'origin/master', '--format=%s').trim().split('\n');
    assert.equal(subjects.filter((s) => /project 050-Infra-foo/.test(s)).length, 1);
  } finally {
    r.cleanup();
  }
});

test('plan 2353: --resume on a plan genuinely still in ready/ degrades to an ordinary fresh claim (moves it, resumed:false)', () => {
  // The mv-skip is derived from where the file RESOLVES, not from the flag — so passing
  // --resume when no takeover is happening must not silently skip a move that was needed.
  const r = makeRepoWithPlan({ folder: 'ready', full: true });
  try {
    const res = doAcquire(r.dir, '050-Infra-foo', {
      slug: '050-Infra-foo',
      host: 'H',
      resume: true,
    });
    assert.equal(res.resumed, false, 'not a takeover — the plan was in ready/');
    r.g('fetch', '-q', 'origin', 'master');
    const tree = r.g('ls-tree', '-r', '--name-only', 'origin/master');
    assert.match(tree, /in-progress\/050-Infra-foo\.md/, 'the move still happened');
    assert.doesNotMatch(tree, /ready\/050-Infra-foo\.md/);
    const body = r.g('show', 'origin/master:docs/superpowers/plans/in-progress/050-Infra-foo.md');
    assert.doesNotMatch(body, /\*\*Takeover:\*\*/, 'no takeover note on a fresh claim');
  } finally {
    r.cleanup();
  }
});

// The board row whose SLUG COLUMN (cell 0) is `slug`. Not a substring scan: once a takeover
// demotes a row, that row's Resume cell NAMES the superseding slug, so `includes(newSlug)`
// finds the demoted row first — the same column-vs-substring trap a board state reader
// must avoid.
function boardRowFor(board, slug) {
  return board.split('\n').find((line) => cellsOf(line)?.[0] === slug);
}

// plan 2394 UPDATED this test. It previously pinned the plan-2353 print-only behaviour
// deliberately ("REPORTS the dead holder's row and leaves it in place"); the whole point of
// 2394 is that an unattended caller cannot act on a printed hint, so the row is now demoted
// inside the same projection commit. The 2353 invariant that survives verbatim: the ROW stays
// on the board (it is not removed/renamed away) so the old worktree survives its own teardown.
// plan 5741 task 4 (S19/S25): the row no longer stores a session state — the claim does — so the
// demote writes the superseded row's resume note only and leaves its State cell alone; the dead
// holder's ACTIVE ended with its claim, which the takeover replaced.
test('plan 2394: a takeover under a NEW slug DEMOTES the dead holder’s row (resume note) in the same projection commit', () => {
  const r = makeRepoWithPlan({ folder: 'in-progress', full: true });
  try {
    // Seed the dead holder's row under a DIFFERENT slug for the same plan id.
    const boardRel = 'docs/handoff/board.md';
    const boardAbs = join(r.dir, ...boardRel.split('/'));
    writeFileSync(
      boardAbs,
      readFileSync(boardAbs, 'utf8').replace(
        '<!-- BOARD-END -->',
        '| 050-Infra-foo-oldslug | `PENDING` | 🔄 ACTIVE | `in-progress/050-Infra-foo.md` · session 1 · host=`DEAD` | 2026-07-24 02:30 | — |\n<!-- BOARD-END -->',
      ),
    );
    r.g('add', '-A');
    r.g('commit', '-qm', 'dead holder row');
    r.g('push', '-q', 'origin', 'master');

    const res = doAcquire(r.dir, '050-Infra-foo', {
      slug: '050-Infra-foo-newslug',
      host: 'H',
      resume: true,
    });
    assert.equal(res.resumed, true);
    assert.deepEqual(
      res.demotedRowSlugs,
      ['050-Infra-foo-oldslug'],
      'the differently-slugged row was retired by the tool, not left for a human',
    );
    assert.deepEqual(res.keptRows, [], 'nothing was exempt here');
    r.g('fetch', '-q', 'origin', 'master');
    const board = r.g('show', 'origin/master:docs/handoff/board.md');
    // BOTH rows present: the old one survives on purpose (its worktree must survive teardown).
    assert.match(board, /050-Infra-foo-oldslug/, 'old row left in place, not renamed away');
    assert.match(board, /050-Infra-foo-newslug/, 'the takeover row was added');
    // …and the old one is marked superseded. Its State cell is not written any more (the session
    // state lives on the claim, plan 5741 S19), and no PAUSED intent stamp is written either.
    const oldRow = boardRowFor(board, '050-Infra-foo-oldslug');
    assert.equal(
      cellsOf(oldRow)[2],
      '🔄 ACTIVE',
      'the demote leaves the State cell as seeded — the takeover writes no row state',
    );
    assert.doesNotMatch(oldRow, /intent-claim/, 'the removed PAUSED intent stamp is not written');
    assert.match(
      oldRow,
      /superseded by `050-Infra-foo-newslug` \(takeover \d{4}-\d{2}-\d{2}\)/,
      'the Resume cell records WHO superseded it (lineage the printed note used to carry)',
    );
    assert.match(
      oldRow,
      /`in-progress\/050-Infra-foo\.md`/,
      'the demoted row keeps its plan pointer — the plan did not move, and rewriting the cell risks lint-board poison',
    );
    const newRow = boardRowFor(board, '050-Infra-foo-newslug');
    assert.match(newRow, /🔄 ACTIVE/, 'exactly one ACTIVE row for the plan id — ours');
    // ONE commit: the demotion rides in the claim projection, never a second push.
    const subjects = r.g('log', 'origin/master', '--format=%s').trim().split('\n');
    assert.equal(
      subjects.filter((s) => /project 050-Infra-foo-newslug/.test(s)).length,
      1,
      'exactly one projection commit — the demote is folded into it, not pushed separately',
    );
    assert.equal(
      subjects.filter((s) => /^chore\(handoff\)/.test(s)).length,
      0,
      'no separate board.mjs write was made',
    );
    // Review finding [0]: the session entry's **Plan:** pointer must name the plan's REAL
    // on-disk basename, never `<slug>.md`. A takeover is where this bites — the new session
    // picks its own slug (that is why staleRowSlugs exists at all), so a slug-derived pointer
    // links to a file that does not exist, in the one artifact plan 2353 exists to make
    // writable. Every other pointer in this same claim already resolved realBasename.
    const entryRel = r
      .g('show', '--stat', '--name-only', '--format=', 'origin/master')
      .split('\n')
      .map((s) => s.trim())
      .find((s) => /^docs\/handoff\/sessions\/.*\.md$/.test(s));
    assert.ok(entryRel, 'a session entry was written by the takeover');
    const entry = r.g('show', `origin/master:${entryRel}`);
    assert.match(
      entry,
      /\*\*Plan:\*\* `docs\/superpowers\/plans\/in-progress\/050-Infra-foo\.md`/,
      'the **Plan:** pointer names the real basename',
    );
    assert.doesNotMatch(
      entry,
      /in-progress\/050-Infra-foo-newslug\.md/,
      'never the slug-derived path — that file does not exist',
    );
  } finally {
    r.cleanup();
  }
});

test('plan 2353: a same-slug takeover demotes nothing (its own row is upserted, not retired)', () => {
  const r = makeRepoWithPlan({ folder: 'in-progress', full: true });
  try {
    const res = doAcquire(r.dir, '050-Infra-foo', {
      slug: '050-Infra-foo',
      host: 'H',
      resume: true,
    });
    assert.equal(res.resumed, true);
    assert.deepEqual(res.demotedRowSlugs, []);
    assert.deepEqual(res.keptRows, []);
  } finally {
    r.cleanup();
  }
});

// The MANDATORY verification from the plan body: a LIVE batch-member row must survive a
// takeover untouched. Demoting it would pause live work and silently detach the member from a
// running batch train — the hazard that made this plan non-trivial.
test('plan 2394: a LIVE batch-member row for the same plan id is NOT demoted by a takeover (end-to-end)', () => {
  const r = makeRepoWithPlan({ folder: 'in-progress', full: true });
  try {
    const boardAbs = join(r.dir, 'docs', 'handoff', 'board.md');
    writeFileSync(
      boardAbs,
      readFileSync(boardAbs, 'utf8').replace(
        '<!-- BOARD-END -->',
        `${ROW_2394.dead}\n${ROW_2394.batch}\n<!-- BOARD-END -->`,
      ),
    );
    r.g('add', '-A');
    r.g('commit', '-qm', 'dead holder row + live batch member row');
    r.g('push', '-q', 'origin', 'master');

    const res = doAcquire(r.dir, '050-Infra-foo', {
      slug: '050-Infra-foo-newslug',
      host: 'H',
      resume: true,
    });
    assert.deepEqual(res.demotedRowSlugs, ['050-Infra-foo-oldslug']);
    assert.deepEqual(res.keptRows, [{ slug: '050-Infra-foo-member', reason: 'batch-member' }]);

    r.g('fetch', '-q', 'origin', 'master');
    const board = r.g('show', 'origin/master:docs/handoff/board.md');
    const memberRow = boardRowFor(board, '050-Infra-foo-member');
    assert.ok(memberRow, 'the live batch member row is still on the board');
    assert.deepEqual(
      cellsOf(memberRow),
      cellsOf(ROW_2394.batch),
      'every batch member cell survives unchanged, including state, claim and resume',
    );
    assert.match(
      boardRowFor(board, '050-Infra-foo-oldslug'),
      /superseded by `050-Infra-foo-newslug`/,
      'the non-batch stale row WAS demoted in the same pass (the spare is targeted, not a blanket skip)',
    );
  } finally {
    r.cleanup();
  }
});

// plan 5741 S25 REWROTE this test. It pinned the plan-2394 MID-LAND exemption (a same-plan row
// whose State cell said 🟢 LANDING was kept, because that cell was the land mutex). The LANDING
// state now lives on the plan's claim and ended with the dead holder's claim at the takeover, so
// a row whose cell still reads 🟢 LANDING is just a superseded row: it is demoted like any other
// (resume note only), and its cells other than the resume note are left as they were.
test('plan 5741 S25: a row whose State cell reads 🟢 LANDING for the same plan id is demoted like any other', () => {
  const r = makeRepoWithPlan({ folder: 'in-progress', full: true });
  try {
    const boardAbs = join(r.dir, 'docs', 'handoff', 'board.md');
    writeFileSync(
      boardAbs,
      readFileSync(boardAbs, 'utf8').replace(
        '<!-- BOARD-END -->',
        `${ROW_2394.landing}\n<!-- BOARD-END -->`,
      ),
    );
    r.g('add', '-A');
    r.g('commit', '-qm', 'mid-land row');
    r.g('push', '-q', 'origin', 'master');

    const res = doAcquire(r.dir, '050-Infra-foo', {
      slug: '050-Infra-foo-newslug',
      host: 'H',
      resume: true,
    });
    assert.deepEqual(res.demotedRowSlugs, ['050-Infra-foo-landing']);
    assert.deepEqual(res.keptRows, [], 'no MID-LAND exemption any more');

    r.g('fetch', '-q', 'origin', 'master');
    const board = r.g('show', 'origin/master:docs/handoff/board.md');
    const landingRow = boardRowFor(board, '050-Infra-foo-landing');
    assert.ok(landingRow, 'the superseded row stays on the board (its worktree survives teardown)');
    const cells = cellsOf(landingRow);
    const seeded = cellsOf(ROW_2394.landing);
    assert.match(
      cells[5],
      /superseded by `050-Infra-foo-newslug` \(takeover \d{4}-\d{2}-\d{2}\)/,
      'the Resume cell records the superseder',
    );
    assert.deepEqual(
      cells.slice(0, 5),
      seeded.slice(0, 5),
      'only the resume note is written — the State cell is not touched',
    );
  } finally {
    r.cleanup();
  }
});

// --- plan 1427 Gate 2: claim-time stub gate ----------------------------------

test('Gate 2: single acquire of a stub plan (no specReview) is REFUSED before the ref is acquired', () => {
  const r = makeRepoWithPlan({ frontmatterLines: ['stage: stub'] });
  try {
    assert.throws(
      () => doAcquire(r.dir, '050-Infra-foo', { slug: '050-Infra-foo', 'lock-only': true }),
      /stage "stub" with no specReview/,
    );
    assert.doesNotMatch(r.lsClaims(), /refs\/claims\/050/, 'no ref leaked — the guard ran first');
  } finally {
    r.cleanup();
  }
});

test('Gate 2: --stub-ok "<note>" WINS over the stub refusal and the Override note lands in the projected body', () => {
  const r = makeRepoWithPlan({ full: true, frontmatterLines: ['stage: stub'] });
  try {
    const res = doAcquire(r.dir, '050-Infra-foo', {
      slug: '050-Infra-foo',
      host: 'H',
      'stub-ok': 'operator green-lit this stub 2026-07-05',
    });
    assert.equal(res.won, true);
    r.g('fetch', '-q', 'origin', 'master');
    const projected = r.g(
      'show',
      'origin/master:docs/superpowers/plans/in-progress/050-Infra-foo.md',
    );
    assert.match(projected, /\*\*Override:\*\* claimed via `--stub-ok`/);
    assert.match(projected, /operator green-lit this stub 2026-07-05/);
  } finally {
    r.cleanup();
  }
});

// plan 8296: stage: stub means a review is owed, whatever sha is left on the plan.
test('Gate 2: a stub WITH a leftover specReview sha is REFUSED before the ref is acquired', () => {
  const r = makeRepoWithPlan({ frontmatterLines: ['stage: stub', 'specReview: 9f8e7d6'] });
  try {
    assert.throws(
      () => doAcquire(r.dir, '050-Infra-foo', { slug: '050-Infra-foo', 'lock-only': true }),
      /its specReview: 9f8e7d6 is no review of this text/,
    );
    assert.doesNotMatch(r.lsClaims(), /refs\/claims\/050/, 'no ref leaked');
  } finally {
    r.cleanup();
  }
});

test('Gate 2: specReview: exempt-mechanical on a 🟩 (non-seed-write) plan PASSES', () => {
  const r = makeRepoWithPlan({
    frontmatterLines: ['stage: stub', 'specReview: exempt-mechanical'],
    bodyExtra: sw('\n> 🟩 **SEED-WRITE: NO** — coord tooling only.\n'),
    seedLane: true,
  });
  try {
    const res = doAcquire(r.dir, '050-Infra-foo', { slug: '050-Infra-foo', 'lock-only': true });
    assert.equal(res.won, true);
  } finally {
    r.cleanup();
  }
});

test('Gate 2 (3943): --stub-ok "<note>" WINS over the specReviewBy: undeclared refusal', () => {
  const r = makeRepoWithPlan({
    full: true,
    frontmatterLines: ['stage: specced', 'specReview: 9f8e7d6', 'specReviewBy: undeclared'],
  });
  try {
    const res = doAcquire(r.dir, '050-Infra-foo', {
      slug: '050-Infra-foo',
      host: 'H',
      'stub-ok': 'operator green-lit this undeclared provenance 2026-09-11',
    });
    assert.equal(res.won, true);
  } finally {
    r.cleanup();
  }
});

test('Gate 2 (3943): a real specReview sha with a DECLARED specReviewBy (or none at all — legacy/grandfathered) PASSES', () => {
  const declared = makeRepoWithPlan({
    frontmatterLines: ['stage: specced', 'specReview: 9f8e7d6', 'specReviewBy: fable-5.1/high'],
  });
  try {
    const res = doAcquire(declared.dir, '050-Infra-foo', {
      slug: '050-Infra-foo',
      'lock-only': true,
    });
    assert.equal(res.won, true);
  } finally {
    declared.cleanup();
  }

  // no specReviewBy key at all (every plan stamped before plan 3004 introduced the
  // field) is a grandfathered legacy shape, not the "undeclared" provenance gap.
  const legacy = makeRepoWithPlan({
    frontmatterLines: ['stage: specced', 'specReview: 9f8e7d6'],
  });
  try {
    const res = doAcquire(legacy.dir, '050-Infra-foo', {
      slug: '050-Infra-foo',
      'lock-only': true,
    });
    assert.equal(res.won, true);
  } finally {
    legacy.cleanup();
  }
});

test('doAcquire: foreign dirt in MAIN does NOT block a claim — it projects via the coord-checkout (plan 989)', () => {
  const r = makeRepoWithPlan({ foreign: true, full: true });
  try {
    // a sibling session left a tracked file uncommitted in the shared main checkout
    writeFileSync(join(r.dir, 'foreign.md'), 'original\nSIBLING UNCOMMITTED EDIT\n');
    // 989: the projection runs in the DISPOSABLE coord-checkout, so MAIN foreign dirt — or a
    // session's own uncommitted code — can no longer abort a claim (the old hard-stop is gone).
    const res = doAcquire(r.dir, '050-Infra-foo', { slug: '050-Infra-foo', host: 'H' });
    assert.equal(res.won, true, 'the claim succeeds despite foreign dirt in MAIN');
    assert.match(r.lsClaims(), claimRx('050'));
    // the plan landed in in-progress/ on origin
    r.g('fetch', '-q', 'origin', 'master');
    assert.match(
      r.g('ls-tree', '-r', '--name-only', 'origin/master'),
      /in-progress\/050-Infra-foo\.md/,
    );
    // the foreign edit in MAIN is UNTOUCHED — the projection never touched MAIN's working tree
    assert.equal(
      readFileSync(join(r.dir, 'foreign.md'), 'utf8'),
      'original\nSIBLING UNCOMMITTED EDIT\n',
    );
  } finally {
    r.cleanup();
  }
});

test('Batch-solo guard: a gate:non-null batch does not refuse — members stay individually claimable (plan 2459 item 5)', () => {
  const r = makeRepoWithPlan({ full: true, basename: '050-Infra-foo.md' });
  try {
    writeBatchMdFixture(r.dir, 'batch-gated', { members: ['050'], gate: 'plan 999 lands' });
    const res = doAcquire(r.dir, '050-Infra-foo', { slug: '050-Infra-foo', 'lock-only': true });
    assert.equal(res.won, true);
  } finally {
    r.cleanup();
  }
});

test('Batch-solo guard: --override-batch-solo "<note>" WINS, and the note lands in BOTH the projected body Override line and the coord commit message (plan 2459 Task 2)', () => {
  const r = makeRepoWithPlan({ full: true, basename: '050-Infra-foo.md' });
  try {
    writeBatchMdFixture(r.dir, 'batch-x', { members: ['050'] });
    const res = doAcquire(r.dir, '050-Infra-foo', {
      slug: '050-Infra-foo',
      host: 'H',
      'override-batch-solo': 'operator wants this landed ahead of its train',
    });
    assert.equal(res.won, true);
    r.g('fetch', '-q', 'origin', 'master');
    const projected = r.g(
      'show',
      'origin/master:docs/superpowers/plans/in-progress/050-Infra-foo.md',
    );
    assert.match(projected, /\*\*Override:\*\* claimed solo via `--override-batch-solo`/);
    assert.match(projected, /operator wants this landed ahead of its train/);
    // the human-readable audit trail (NOT the machine-parsed ref-CAS claim message, which
    // stays a 4-line lock contract) also carries the override note.
    const subjects = r.g('log', 'origin/master', '--format=%s').trim().split('\n');
    assert.match(
      subjects[0],
      /OVERRIDE batch-solo: "operator wants this landed ahead of its train"/,
    );
  } finally {
    r.cleanup();
  }
});

test('Batch-solo guard: a plan with no batches dir at all is unaffected (byte-identical to pre-2459)', () => {
  const r = makeRepoWithPlan({ full: true, basename: '050-Infra-foo.md' });
  try {
    const res = doAcquire(r.dir, '050-Infra-foo', { slug: '050-Infra-foo', 'lock-only': true });
    assert.equal(res.won, true);
  } finally {
    r.cleanup();
  }
});

test('Batch-solo guard: a batch roster naming a DIFFERENT plan id does not refuse this claim', () => {
  const r = makeRepoWithPlan({ full: true, basename: '050-Infra-foo.md' });
  try {
    writeBatchMdFixture(r.dir, 'batch-other', { members: ['999'] });
    const res = doAcquire(r.dir, '050-Infra-foo', { slug: '050-Infra-foo', 'lock-only': true });
    assert.equal(res.won, true);
  } finally {
    r.cleanup();
  }
});

test('Batch-solo guard: the survivor of a 2-member batch whose co-member is ARCHIVED passes without --override-batch-solo (plan 4246)', () => {
  const r = makeRepoWithPlan({ full: true, basename: '050-Infra-foo.md' });
  try {
    writeBatchMdFixture(r.dir, 'batch-x', { members: ['049', '050'] });
    // A date-slugged archive name (review finding b6ad2d) must still count as archived.
    writeArchivedPlanFixture(r, '049-2026-05-21-landed-solo.md');
    const res = doAcquire(r.dir, '050-Infra-foo', { slug: '050-Infra-foo', 'lock-only': true });
    assert.equal(res.won, true);
  } finally {
    r.cleanup();
  }
});

test('Batch-solo guard: a 3-member batch with 1 ARCHIVED member still holds its 2 live members (plan 4246)', () => {
  const r = makeRepoWithPlan({ full: true, basename: '050-Infra-foo.md' });
  try {
    writeBatchMdFixture(r.dir, 'batch-x', { members: ['049', '050', '051'] });
    writeArchivedPlanFixture(r, '049-Infra-landed-solo.md');
    assert.throws(
      () => doAcquire(r.dir, '050-Infra-foo', { slug: '050-Infra-foo', 'lock-only': true }),
      /member of runnable batch "batch-x"/,
    );
  } finally {
    r.cleanup();
  }
});

// Review finding b35525: the roster must come from the SAME origin commit as the archive list.
// Origin lists 3 members with 1 archived (still a live 2-car train → held); a stale LOCAL batch.md
// that lists only 2 members (which would read as dissolved) must be ignored.
test('Batch-solo guard: a stale LOCAL batch.md is ignored — the origin roster (3 members, 1 archived) still holds (plan 4246, review b35525)', () => {
  const r = makeRepoWithPlan({ full: true, basename: '050-Infra-foo.md' });
  try {
    writeBatchMdFixture(r.dir, 'batch-x', { members: ['049', '050', '051'] });
    writeArchivedPlanFixture(r, '049-Infra-landed-solo.md');
    writeBatchMdFixture(r.dir, 'batch-x', { members: ['049', '050'], push: false });
    assert.throws(
      () => doAcquire(r.dir, '050-Infra-foo', { slug: '050-Infra-foo', 'lock-only': true }),
      /member of runnable batch "batch-x"/,
    );
  } finally {
    r.cleanup();
  }
});

test('Batch-solo guard: a batch.md that exists only on LOCAL disk (never pushed) holds nothing (plan 4246, review b35525)', () => {
  const r = makeRepoWithPlan({ full: true, basename: '050-Infra-foo.md' });
  try {
    writeBatchMdFixture(r.dir, 'batch-local', { members: ['050', '051'], push: false });
    const res = doAcquire(r.dir, '050-Infra-foo', { slug: '050-Infra-foo', 'lock-only': true });
    assert.equal(res.won, true);
  } finally {
    r.cleanup();
  }
});

// --- plan 871: mint-session CLI (race-safe number for non-pickup writers) -----

test('mint-session CLI: returns a monotonic session number from the CAS counter', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    const run = () =>
      JSON.parse(
        execFileSync(process.execPath, [CLAIM_PLAN_CLI, 'mint-session'], {
          cwd: dir,
          encoding: 'utf8',
        }).trim(),
      );
    const a = run();
    const b = run();
    assert.equal(a.sessionNum, 1);
    assert.equal(b.sessionNum, 2, 'second mint advances the counter — no collision');
  } finally {
    cleanup();
  }
});

test('doAcquireBatch: happy path — N refs won, ONE projection commit, N in-progress + N board rows + ONE session entry + the batch line on every claim', () => {
  const r = makeRepoWithPlans([{ basename: '1362-DQ-a.md' }, { basename: '1365-Infra-b.md' }]);
  try {
    const res = doAcquireBatch(r.dir, ['1362', '1365'], {
      slug: 'batch-2026-07-03-x',
      host: 'H',
    });
    assert.equal(res.won, true);
    assert.equal(res.batch, true);
    assert.equal(res.projected, true);
    assert.equal(res.members.length, 2);
    assert.deepEqual(
      res.members.map((m) => m.planId),
      ['1362', '1365'],
    );
    for (const m of res.members) {
      assert.match(m.claimSha, /^[0-9a-f]{7,40}$/);
      assert.match(m.path, /^docs\/superpowers\/plans\/in-progress\//);
    }

    r.g('fetch', '-q', 'origin', 'master');
    const tree = r.g('ls-tree', '-r', '--name-only', 'origin/master');
    assert.match(tree, /in-progress\/1362-DQ-a\.md/);
    assert.match(tree, /in-progress\/1365-Infra-b\.md/);
    assert.doesNotMatch(tree, /ready\/1362-DQ-a\.md/);
    assert.doesNotMatch(tree, /ready\/1365-Infra-b\.md/);

    const board = r.g('show', 'origin/master:docs/handoff/board.md');
    assert.match(board, /1362-DQ-a/);
    assert.match(board, /1365-Infra-b/);
    assert.match(board, /batch=`batch-2026-07-03-x`/g);
    assert.equal((board.match(/🔄 ACTIVE/g) || []).length, 2, 'two ACTIVE board rows');

    const sessionFiles = tree
      .split('\n')
      .filter((p) => /^docs\/handoff\/sessions\/.*session-\d/.test(p));
    assert.equal(sessionFiles.length, 1, 'exactly one session-entry stub for the whole batch');
    const stub = r.g('show', `origin/master:${sessionFiles[0]}`);
    assert.match(stub, /1362-DQ-a\.md/);
    assert.match(stub, /1365-Infra-b\.md/);

    // plan 5741 task 4: no manifest file; each member's claim carries batch=<slug>, and the
    // members are read back off the claims.
    assert.throws(() =>
      r.g('show', 'origin/master:docs/superpowers/batches/batch-2026-07-03-x/manifest.json'),
    );
    for (const id of ['1362', '1365'])
      assert.equal(readLease(r.dir, id).fields.batch, 'batch-2026-07-03-x');
    assert.deepEqual(batchMembersFromClaims(r.dir, 'batch-2026-07-03-x'), ['1362', '1365']);

    // plan 1467: an ad-hoc batch (no pre-existing roster folder) gets a batch.md synthesized
    // at claim, stamped status: claimed.
    const batchMd = r.g(
      'show',
      'origin/master:docs/superpowers/batches/batch-2026-07-03-x/batch.md',
    );
    assert.match(batchMd, /^slug: batch-2026-07-03-x$/m);
    assert.match(batchMd, /^status: claimed$/m);
    assert.match(batchMd, /^members: \[1362, 1365\]$/m);

    const subjects = r.g('log', 'origin/master', '--format=%s').trim().split('\n');
    assert.equal(
      subjects.filter((s) => /project batch batch-2026-07-03-x/.test(s)).length,
      1,
      'exactly one projection commit for the whole batch',
    );
  } finally {
    r.cleanup();
  }
});

// plan 2460 Phase 2: the batch analogue of the single-plan executor-provenance test above —
// every member's board row gets the stamp AND the ONE batch session stub carries it.
test('doAcquireBatch: --model-id/--dispatch-mode stamp every member board row + the ONE batch session stub', () => {
  const r = makeRepoWithPlans([{ basename: '1362-DQ-a.md' }, { basename: '1365-Infra-b.md' }]);
  try {
    const res = doAcquireBatch(r.dir, ['1362', '1365'], {
      slug: 'batch-2026-07-26-x',
      host: 'H',
      'model-id': 'claude-sonnet-5',
      'dispatch-mode': 'cloud-drain',
    });
    assert.equal(res.won, true);
    assert.equal(res.modelId, 'claude-sonnet-5');
    assert.equal(res.dispatchMode, 'cloud-drain');

    r.g('fetch', '-q', 'origin', 'master');
    const board = r.g('show', 'origin/master:docs/handoff/board.md');
    assert.equal(
      (board.match(/exec=`cloud-drain` model=`claude-sonnet-5`/g) || []).length,
      2,
      'both member rows carry the stamp',
    );

    const tree = r.g('ls-tree', '-r', '--name-only', 'origin/master');
    const sessionFile = tree
      .split('\n')
      .find((p) => /docs\/handoff\/sessions\/.*session-\d/.test(p));
    const stub = r.g('show', `origin/master:${sessionFile}`);
    const lines = stub.split('\n');
    const hostIdx = lines.findIndex((l) => l.startsWith('**Host:**'));
    assert.ok(hostIdx >= 0);
    assert.equal(
      lines[hostIdx + 1],
      '**Executor:** `cloud-drain` · model `claude-sonnet-5`',
      'the Executor line lands immediately after Host in the batch stub too',
    );
  } finally {
    r.cleanup();
  }
});

test('doAcquireBatch: a PRE-EXISTING batch.md roster entry is STAMPED status: claimed, not re-synthesized (plan 1467)', () => {
  const r = makeRepoWithPlans([{ basename: '1362-DQ-a.md' }, { basename: '1365-Infra-b.md' }]);
  try {
    // seed a proposed batch.md folder (what a board-pass writes) BEFORE the claim.
    const batchMdRel = 'docs/superpowers/batches/batch-2026-07-03-x/batch.md';
    const batchMdAbs = join(r.dir, ...batchMdRel.split('/'));
    mkdirSync(dirname(batchMdAbs), { recursive: true });
    writeFileSync(
      batchMdAbs,
      [
        '---',
        'slug: batch-2026-07-03-x',
        'lane: 🟩',
        'members: [1362, 1365]',
        'gate: null',
        'status: proposed',
        '---',
        '',
        '# batch-2026-07-03-x',
        '',
        'A distinctive theme that must survive the claim stamp.',
        '',
      ].join('\n'),
    );
    r.g('add', '-A');
    r.g('commit', '-qm', 'seed proposed batch folder');
    r.g('push', '-q', 'origin', 'master');

    const res = doAcquireBatch(r.dir, ['1362', '1365'], {
      slug: 'batch-2026-07-03-x',
      host: 'H',
    });
    assert.equal(res.won, true);

    const batchMd = r.g('show', `origin/master:${batchMdRel}`);
    assert.match(batchMd, /^status: claimed$/m);
    assert.doesNotMatch(batchMd, /status: proposed/);
    // lane + theme preserved (stamped in place, not regenerated as an ad-hoc entry)
    assert.match(batchMd, /^lane: 🟩$/m);
    assert.match(batchMd, /A distinctive theme that must survive the claim stamp\./);
  } finally {
    r.cleanup();
  }
});

test('doAcquireBatch: all-or-release — a pre-claimed member LOSES the whole batch and releases the other ref', () => {
  const r = makeRepoWithPlans([{ basename: '1362-DQ-a.md' }, { basename: '1365-Infra-b.md' }]);
  const dir2 = mkdtempSync(join(tmpdir(), 'batch-work2-'));
  try {
    // a second clone pre-claims 1365 before our batch runs
    const g2 = (...a) => execFileSync('git', ['-C', dir2, ...a], { encoding: 'utf8' });
    g2('init', '-q', '-b', 'master');
    g2('config', 'user.email', 't@t.t');
    g2('config', 'user.name', 'T');
    g2('config', 'commit.gpgsign', 'false');
    g2('remote', 'add', 'origin', r.origin);
    acquireRef(dir2, {
      planId: '1365',
      message: 'claim plan=1365\nsession=RIVAL\nhost=RIVAL-HOST\niso=2026-07-03T00:00:00Z\n',
    });

    const res = doAcquireBatch(r.dir, ['1362', '1365'], { slug: 'batch-2026-07-03-y', host: 'H' });
    assert.equal(res.won, false);
    assert.equal(res.batch, true);
    assert.equal(res.lostOn, '1365');
    assert.equal(res.holder.host, 'RIVAL-HOST');

    // plan 3756: releasing leaves a TOMBSTONE on the ref rather than deleting it, so
    // "released" is asserted through readHolder (which reads a tombstone as unheld), never
    // by the ref's absence — that would now pass whether or not the release happened.
    assert.equal(readHolder(r.dir, '1362'), null, '1362 ref was released — no leak');
    assert.match(r.lsClaims(), claimRx('1365'), "1365's ref is still held by the rival, untouched");
  } finally {
    rmSync(dir2, { recursive: true, force: true });
    r.cleanup();
  }
});

// plan 2844 review: the batch path shares doAcquire's `'date' in flags` discrimination, so it
// must refuse the same two typo shapes rather than defaulting them to today.
for (const [label, date] of [
  ['valueless (--date at end of argv)', undefined],
  ['explicitly empty (--date=)', ''],
]) {
  test(`doAcquireBatch: a ${label} --date is REFUSED, not defaulted to today`, () => {
    const r = makeRepoWithPlans([{ basename: '1362-DQ-a.md' }, { basename: '1365-Infra-b.md' }]);
    try {
      assert.throws(
        () => doAcquireBatch(r.dir, ['1362', '1365'], { slug: 'batch-2026-08-04-x', date }),
        /must be YYYY-MM-DD/,
      );
      assert.doesNotMatch(r.lsClaims(), /refs\/claims\//, 'no ref was left held after the throw');
    } finally {
      r.cleanup();
    }
  });
}

test('doAcquireBatch: --force bypasses a SEED-WRITE banner mismatch (both members specced, claude lane) and still projects', () => {
  const r = makeRepoWithPlans([
    { basename: '1362-DQ-a.md', seedWrite: 'NO' },
    { basename: '1365-Infra-b.md', seedWrite: 'YES' },
  ]);
  try {
    const res = doAcquireBatch(r.dir, ['1362', '1365'], {
      slug: 'batch-2026-07-03-z',
      force: true,
    });
    assert.equal(res.won, true);
    assert.equal(res.members.length, 2);
  } finally {
    r.cleanup();
  }
});

for (const lanes of [
  ['sol', 'sol'],
  ['sol', 'claude'],
  ['claude', 'sol'],
  ['claude', 'claude'],
]) {
  test(`CLI batch: admits ${lanes.join('+')} without force`, () => {
    const r = makeRepoWithPlans([
      { basename: '1362-DQ-a.md', execModel: lanes[0] },
      { basename: '1365-Infra-b.md', execModel: lanes[1] },
    ]);
    try {
      const result = spawnSync(
        process.execPath,
        [CLAIM_PLAN_CLI, 'batch', '1362', '1365', '--slug', 'batch-5451-test'],
        {
          cwd: r.dir,
          encoding: 'utf8',
          env: { ...process.env, COORD_SESSION_ID: '5451-fixture' },
        },
      );
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.equal(parseClaimMessage(readHolder(r.dir, '1362').body).sessionUuid, '5451-fixture');
      assert.equal(parseClaimMessage(readHolder(r.dir, '1365').body).sessionUuid, '5451-fixture');
    } finally {
      r.cleanup();
    }
  });
}

for (const force of [false, true]) {
  test(`CLI batch: unknown lane refuses before any claim, force=${force}`, () => {
    const r = makeRepoWithPlans([
      { basename: '1362-DQ-a.md', execModel: 'sol' },
      { basename: '1365-Infra-b.md', execModel: 'typo' },
    ]);
    try {
      const result = spawnSync(
        process.execPath,
        [
          CLAIM_PLAN_CLI,
          'batch',
          '1362',
          '1365',
          '--slug',
          'batch-5451-unknown',
          ...(force ? ['--force'] : []),
        ],
        { cwd: r.dir, encoding: 'utf8', env: { ...process.env, COORD_SESSION_ID: '5451-fixture' } },
      );
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /unrecognized execModel/);
      assert.equal(readHolder(r.dir, '1362'), null);
      assert.equal(readHolder(r.dir, '1365'), null);
    } finally {
      r.cleanup();
    }
  });
}

test('doAcquireBatch: a stub member + --stub-ok "<note>" is ACCEPTED and still projects', () => {
  const r = makeRepoWithPlans([
    { basename: '1362-DQ-a.md', stage: 'stub' },
    { basename: '1365-Infra-b.md' },
  ]);
  try {
    const res = doAcquireBatch(r.dir, ['1362', '1365'], {
      slug: 'batch-2026-07-03-z',
      'stub-ok': 'operator-authorized 2026-07-05, plan 1427 dry run',
    });
    assert.equal(res.won, true);
    assert.equal(res.members.length, 2);
  } finally {
    r.cleanup();
  }
});

test('plan 2536: doAcquireBatch eligibility gate reads member bodies AND coord.config.json seedLane at the SAME origin/master sha', () => {
  const { dir, cleanup } = makeBareOrigin();
  let coordDir;
  try {
    // `dir`'s own on-disk tree has NO coord.config.json and NEVER saw either member file —
    // under the pre-2536 bug, doAcquireBatch would read loadCoordConfig(dir) (seedLane=false,
    // forcing 🟩 regardless of the banner below) and activePathFor(ioFromDir(dir), …) (which would not
    // even resolve these members, since dir's own tree never had them).
    assert.equal(existsSync(join(dir, 'coord.config.json')), false);

    // A sibling coord write flips seedLane ON and lands BOTH batch members — one carrying a
    // stage:stub + specReview:exempt-mechanical claim over a 🟥 Gate-1 pipeline field flip,
    // the other an ordinary specced member — in the SAME commit, straight on origin/master.
    coordDir = pushConfigAndPlansViaCoordCheckoutSim(
      dir,
      { seedShardDir: 'backend/src/data/seed', land: { specReviewGatedFields: PIPELINE_FIELDS } },
      [
        {
          folder: 'ready',
          basename: '2536-Infra-batch-a.md',
          bodyText: [
            '---',
            'summary: "x"',
            // checkBatchEligibility's own stage gate (batch requires "specced" unless
            // --stub-ok) runs BEFORE checkStubClaimGate — a stage:"stub" member would be
            // refused on the stage check alone, never reaching the exempt-mechanical
            // narrowing this test targets. "specced" + a lingering specReview:
            // exempt-mechanical is the unusual-but-schema-legal combination that reaches it.
            'stage: specced',
            'execModel: claude',
            'specReview: exempt-mechanical',
            '---',
            '',
            '# 2536-Infra-batch-a.md',
            '',
            sw('> 🟥 **SEED-WRITE: YES** — flips acceptsAcuteCases.'),
            '',
            'Demotes acceptsAcuteCases on rec-1097.',
            '',
          ].join('\n'),
        },
        {
          folder: 'ready',
          basename: '2537-Infra-batch-b.md',
          bodyText: [
            '---',
            'summary: "y"',
            'stage: specced',
            'execModel: claude',
            '---',
            '',
            '# 2537-Infra-batch-b.md',
            '',
            sw('> 🟩 **SEED-WRITE: NO** — no record data.'),
            '',
            'Body.',
            '',
          ].join('\n'),
        },
      ],
    );

    // `dir`'s own working tree still has no coord.config.json at all — proving any refusal
    // below can only come from a FRESH origin/master read, not a locally-cached copy.
    assert.equal(existsSync(join(dir, 'coord.config.json')), false);

    assert.throws(
      () =>
        doAcquireBatch(dir, ['2536', '2537'], {
          slug: 'batch-2026-07-27-cfg-fresh',
          'lock-only': true,
        }),
      /plan 2536: .*exempt-mechanical.*cannot cover/,
    );
    assert.doesNotMatch(
      execFileSync('git', ['-C', dir, 'ls-remote', 'origin', 'refs/claims/*'], {
        encoding: 'utf8',
      }),
      /refs\/claims\//,
      'no ref leaked — the eligibility gate ran before any ref was acquired',
    );
  } finally {
    if (coordDir) rmSync(coordDir, { recursive: true, force: true });
    cleanup();
  }
});

test('plan 2536: a batch member with a STALE local mainDir copy is judged against the FRESH origin/master content, not the stale local one', () => {
  const { dir, cleanup } = makeBareOrigin();
  let coordDir;
  try {
    // `dir` commits + pushes an INITIAL, SAFE version of the plan (no exempt-mechanical, no
    // pipeline-field mention) — dir and origin agree at this point in time.
    const rel1 = 'docs/superpowers/plans/ready/2536-Infra-batch-stale.md';
    const abs1 = join(dir, ...rel1.split('/'));
    mkdirSync(dirname(abs1), { recursive: true });
    writeFileSync(
      abs1,
      [
        '---',
        'summary: "x"',
        'stage: specced',
        'execModel: claude',
        '---',
        '',
        '# 2536-Infra-batch-stale.md',
        '',
        sw('> 🟩 **SEED-WRITE: NO** — no record data.'),
        '',
        'Body.',
        '',
      ].join('\n'),
    );
    const rel2 = 'docs/superpowers/plans/ready/2537-Infra-batch-stale-b.md';
    const abs2 = join(dir, ...rel2.split('/'));
    writeFileSync(
      abs2,
      [
        '---',
        'summary: "y"',
        'stage: specced',
        'execModel: claude',
        '---',
        '',
        '# 2537-Infra-batch-stale-b.md',
        '',
        sw('> 🟩 **SEED-WRITE: NO** — no record data.'),
        '',
        'Body.',
        '',
      ].join('\n'),
    );
    execFileSync('git', ['-C', dir, 'add', '-A'], { encoding: 'utf8' });
    execFileSync('git', ['-C', dir, 'commit', '-qm', 'seed initial safe plan bodies'], {
      encoding: 'utf8',
    });
    execFileSync('git', ['-C', dir, 'push', '-q', 'origin', 'master'], { encoding: 'utf8' });

    // A sibling coord write REPLACES the first member's body with a stage:stub +
    // specReview:exempt-mechanical claim over a 🟥 Gate-1 pipeline field flip, AND flips
    // seedLane ON — landing straight on origin/master. `dir`'s own working tree/index is
    // NEVER touched: its on-disk copy of 2536-Infra-batch-stale.md and its (absent)
    // coord.config.json stay exactly as committed above — genuinely stale relative to origin.
    coordDir = pushConfigAndPlansViaCoordCheckoutSim(
      dir,
      { seedShardDir: 'backend/src/data/seed', land: { specReviewGatedFields: PIPELINE_FIELDS } },
      [
        {
          folder: 'ready',
          basename: '2536-Infra-batch-stale.md',
          bodyText: [
            '---',
            'summary: "x"',
            // See the sibling test above: "specced" (not "stub") is required so
            // checkBatchEligibility's outer stage gate doesn't refuse before the
            // exempt-mechanical narrowing this test targets ever runs.
            'stage: specced',
            'execModel: claude',
            'specReview: exempt-mechanical',
            '---',
            '',
            '# 2536-Infra-batch-stale.md',
            '',
            sw('> 🟥 **SEED-WRITE: YES** — flips acceptsAcuteCases.'),
            '',
            'Demotes acceptsAcuteCases on rec-1097.',
            '',
          ].join('\n'),
        },
      ],
    );

    // Sanity: dir's own local copy is still the OLD, safe content — proving the local file on
    // disk was never touched by the sibling coord push.
    assert.match(readFileSync(abs1, 'utf8'), /stage: specced/);
    assert.doesNotMatch(readFileSync(abs1, 'utf8'), /exempt-mechanical/);
    assert.equal(existsSync(join(dir, 'coord.config.json')), false);

    // Under the pre-2536 bug, doAcquireBatch would read dir's own stale local copy (stage:
    // specced, no pipeline-field mention) and the claim would PASS. The fix reads origin/master
    // fresh instead, so it must REFUSE on the updated content.
    assert.throws(
      () =>
        doAcquireBatch(dir, ['2536', '2537'], {
          slug: 'batch-2026-07-27-stale',
          'lock-only': true,
        }),
      /plan 2536: .*exempt-mechanical.*cannot cover/,
    );
  } finally {
    if (coordDir) rmSync(coordDir, { recursive: true, force: true });
    cleanup();
  }
});

test('doAcquireBatch --lock-only: wins refs + mints ONE session number, defers projection', () => {
  const r = makeRepoWithPlans([{ basename: '1362-DQ-a.md' }, { basename: '1365-Infra-b.md' }]);
  try {
    const res = doAcquireBatch(r.dir, ['1362', '1365'], {
      slug: 'batch-2026-07-03-w',
      'lock-only': true,
    });
    assert.equal(res.won, true);
    assert.equal(res.projected, false);
    assert.equal(res.members.length, 2);
    assert.match(r.lsClaims(), claimRx('1362'));
    assert.match(r.lsClaims(), claimRx('1365'));
    // nothing projected — origin/master is untouched
    r.g('fetch', '-q', 'origin', 'master');
    assert.doesNotMatch(
      r.g('ls-tree', '-r', '--name-only', 'origin/master'),
      /in-progress\/1362-DQ-a\.md/,
    );
  } finally {
    r.cleanup();
  }
});

// --- plan 1478: derail (mid-train batch-member reconcile) ---------------------

// Set a stable session id so the batch claim STORES it and doDerail's non-force release
// (owner-checked) matches it. Restores the prior value.
function withSessionId(id, fn) {
  const names = [
    'COORD_SESSION_ID',
    'CLAUDE_CODE_SESSION_ID',
    'CODEX_SESSION_ID',
    'CODEX_THREAD_ID',
    'GROK_SESSION_ID',
  ];
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  for (const name of names) delete process.env[name];
  process.env.CLAUDE_CODE_SESSION_ID = id;
  try {
    return fn();
  } finally {
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  }
}

test('doDerail: removes the member board row in ONE commit and releases its claim, so it leaves the batch; survivor untouched (plan 1478 / 5741)', () => {
  const r = makeRepoWithPlans([{ basename: '1362-DQ-a.md' }, { basename: '1365-Infra-b.md' }]);
  try {
    withSessionId('derail-test-sess', () => {
      const claimed = doAcquireBatch(r.dir, ['1362', '1365'], {
        slug: 'batch-2026-07-03-x',
        host: 'H',
      });
      assert.equal(claimed.won, true);
      assert.match(r.lsClaims(), claimRx('1362'));

      const res = doDerail(r.dir, '1362', {});
      assert.equal(res.changed, true);
      assert.equal(res.slug, 'batch-2026-07-03-x');
      assert.equal(res.rowSlug, '1362-DQ-a');
      assert.equal(res.released.released, true, 'claim ref released (owner match)');

      r.g('fetch', '-q', 'origin', 'master');
      // (a) the batch's members (its live claims) are now only the survivor.
      assert.deepEqual(
        batchMembersFromClaims(r.dir, 'batch-2026-07-03-x'),
        ['1365'],
        'derailed member dropped, survivor kept',
      );

      // (b) board row for the derailed member gone; survivor's row intact.
      const board = r.g('show', 'origin/master:docs/handoff/board.md');
      assert.doesNotMatch(board, /1362-DQ-a/, 'derailed member board row removed');
      assert.match(board, /1365-Infra-b/, 'surviving member board row intact');

      // (c) the board change landed in exactly ONE derail projection commit.
      const subjects = r.g('log', 'origin/master', '--format=%s').trim().split('\n');
      assert.equal(
        subjects.filter((s) => /chore\(derail\): drop 1362 from batch batch-2026-07-03-x/.test(s))
          .length,
        1,
        'exactly one atomic derail commit',
      );

      // (d) claim ref released; survivor's claim untouched.
      assert.equal(readHolder(r.dir, '1362'), null, 'derailed claim released');
      assert.match(r.lsClaims(), claimRx('1365'), 'survivor claim untouched');
    });
  } finally {
    r.cleanup();
  }
});

test('doDerail: idempotent — a second run finds the member no longer claimed in the batch, no-op (changed:false), no crash, no extra commit (plan 1478)', () => {
  const r = makeRepoWithPlans([{ basename: '1362-DQ-a.md' }, { basename: '1365-Infra-b.md' }]);
  try {
    withSessionId('derail-test-sess', () => {
      doAcquireBatch(r.dir, ['1362', '1365'], { slug: 'batch-2026-07-03-x', host: 'H' });
      doDerail(r.dir, '1362', {});
      r.g('fetch', '-q', 'origin', 'master');
      const commitsAfterFirst = r.g('rev-list', '--count', 'origin/master').trim();

      const res2 = doDerail(r.dir, '1362', {});
      assert.equal(res2.changed, false, '1362 no longer holds a batch claim → no-op');
      // idempotent release: the ref is already gone → releaseClaim reports already-gone/unheld,
      // never throws.
      assert.equal(res2.released.released ? true : res2.released.reason !== undefined, true);

      r.g('fetch', '-q', 'origin', 'master');
      const commitsAfterSecond = r.g('rev-list', '--count', 'origin/master').trim();
      assert.equal(commitsAfterSecond, commitsAfterFirst, 'no extra commit on the no-op re-run');
    });
  } finally {
    r.cleanup();
  }
});

test('doDerail: derailing the LAST surviving member DISSOLVES the batch — batch.md folder deleted, no member left (review-fix)', () => {
  const r = makeRepoWithPlans([{ basename: '1362-DQ-a.md' }, { basename: '1365-Infra-b.md' }]);
  try {
    withSessionId('derail-dissolve-sess', () => {
      // Seed a proposed batch.md folder so the dissolve exercises the folder-removal path too.
      const batchMdRel = 'docs/superpowers/batches/batch-2026-07-03-x/batch.md';
      const batchMdAbs = join(r.dir, ...batchMdRel.split('/'));
      mkdirSync(dirname(batchMdAbs), { recursive: true });
      writeFileSync(
        batchMdAbs,
        [
          '---',
          'slug: batch-2026-07-03-x',
          'lane: 🟩',
          'members: [1362, 1365]',
          'gate: null',
          'status: proposed',
          '---',
          '',
          '# batch-2026-07-03-x',
          '',
          'Theme.',
          '',
        ].join('\n'),
      );
      r.g('add', '-A');
      r.g('commit', '-qm', 'seed proposed batch folder');
      r.g('push', '-q', 'origin', 'master');

      doAcquireBatch(r.dir, ['1362', '1365'], { slug: 'batch-2026-07-03-x', host: 'H' });

      // Derail the first member — ordinary path, batch survives with one member.
      const res1 = doDerail(r.dir, '1362', {});
      assert.equal(res1.dissolved, false, 'batch survives while a member remains');
      r.g('fetch', '-q', 'origin', 'master');
      assert.deepEqual(batchMembersFromClaims(r.dir, 'batch-2026-07-03-x'), ['1365']);

      // Derail the LAST member — DISSOLVES the batch.
      const res2 = doDerail(r.dir, '1365', {});
      assert.equal(res2.changed, true);
      assert.equal(res2.dissolved, true, 'last-member derail dissolves the batch');
      assert.equal(res2.slug, 'batch-2026-07-03-x');

      r.g('fetch', '-q', 'origin', 'master');
      // (a) no live claim names the batch any more (the landing queue prunes its slot).
      assert.deepEqual(batchMembersFromClaims(r.dir, 'batch-2026-07-03-x'), []);
      // (b) the batch.md folder file is gone too — the batch drops off the live roster.
      assert.throws(
        () => r.g('show', `origin/master:${batchMdRel}`),
        'the dissolved batch.md must be removed so the folder leaves the roster',
      );
      // (c) both member board rows removed.
      const board = r.g('show', 'origin/master:docs/handoff/board.md');
      assert.doesNotMatch(board, /1362-DQ-a/);
      assert.doesNotMatch(board, /1365-Infra-b/);
      // (d) both claim refs released.
      assert.doesNotMatch(r.lsClaims(), /refs\/claims\/136[25]/, 'both claims released');
    });
  } finally {
    r.cleanup();
  }
});

test('doDerail: a member RENAMED while claimed (execModel Infra→FABLE stamp) still gets its board row removed — keyed by plan id, no orphan (plan 1801)', () => {
  const r = makeRepoWithPlans([{ basename: '1362-Infra-a.md' }, { basename: '1365-Infra-b.md' }]);
  try {
    withSessionId('derail-rename-sess', () => {
      doAcquireBatch(r.dir, ['1362', '1365'], { slug: 'batch-2026-07-13-x', host: 'H' });

      // The acquire projected onto origin/master via the disposable coord-checkout — sync the
      // fixture's working tree before renaming the (now in-progress/) plan file locally.
      r.g('fetch', '-q', 'origin', 'master');
      r.g('reset', '-q', '--hard', 'origin/master');

      // Mid-train re-verdict: the edit-plan execModel stamp RENAMES the claimed plan's file.
      // The board row, created at claim time, still carries the OLD slug `1362-Infra-a` —
      // the exact coord-spine9 1785 desync this plan pins.
      r.g(
        'mv',
        'docs/superpowers/plans/in-progress/1362-Infra-a.md',
        'docs/superpowers/plans/in-progress/1362-FABLE-a.md',
      );
      r.g('commit', '-qm', 'docs(plans): stamp 1362 execModel fable (renames the file)');
      r.g('push', '-q', 'origin', 'master');

      const res = doDerail(r.dir, '1362', {});
      assert.equal(res.changed, true);
      assert.deepEqual(
        res.removedRowSlugs,
        ['1362-Infra-a'],
        'the OLD-slug row is found via the stable plan id and removed',
      );

      r.g('fetch', '-q', 'origin', 'master');
      const board = r.g('show', 'origin/master:docs/handoff/board.md');
      assert.doesNotMatch(board, /1362-Infra-a/, 'no orphaned old-slug row (the 1785 incident)');
      assert.match(board, /1365-Infra-b/, 'survivor row untouched');
      assert.deepEqual(batchMembersFromClaims(r.dir, 'batch-2026-07-13-x'), ['1365']);
    });
  } finally {
    r.cleanup();
  }
});

// --- plan 2426: the write-time board gate on the claim paths -------------------------
//
// Acceptance criteria 1 + 2, demonstrated against the real bare-origin sandbox (the plan
// asks for a test, "not an argument"): a claim of a plan carrying a LIVE **Blocked-by:**
// line is REFUSED; `--blocked-ok "<note>"` overrides it and keeps the live line verbatim;
// a now-STALE line is dropped by the claim itself.

// ONE declaration line for both cases on purpose: whether it is LIVE or STALE is decided
// entirely by plan 2357's own folder + shipped-stamp below, never by how the line is worded.
const BLOCKED_BY_2357 = '**Blocked-by:** plan 2357 — must land first.';

// A shipped blocker: archived AND carrying the ✅ COMPLETED stamp. Archive presence alone
// is deliberately not enough (plan 1836), so the stamp is what makes the line STALE.
const shippedBlocker = {
  folder: 'archive',
  basename: '2357-Pipe-blocker.md',
  status: '**Status:** ✅ COMPLETED — landed 2026-07-25.',
};

const openBlocker = { folder: 'ready', basename: '2357-Pipe-blocker.md' };

test('2426 A1: acquire of a plan with a LIVE Blocked-by is REFUSED by the board gate', () => {
  const r = makeRepoWithPlans([
    openBlocker,
    { basename: '2358-Coord-x.md', bodyExtra: BLOCKED_BY_2357 },
  ]);
  try {
    assert.throws(
      () => doAcquire(r.dir, '2358', { slug: '2358-Coord-x', host: 'H' }),
      (e) => {
        assert.match(e.message, /REFUSING this write/);
        assert.match(e.message, /open blockers: 2357/);
        return true;
      },
    );
    // The refusal releases the just-won ref (doAcquire's projection-failure rollback), so a
    // retry after the operator re-files the plan starts clean instead of fighting a leak.
    assert.doesNotMatch(r.lsClaims(), /refs\/claims\/2358/, 'no leaked claim ref');
    // …and NOTHING reached origin/master: the plan is still in ready/, un-flipped.
    r.g('fetch', '-q', 'origin', 'master');
    const tree = r.g('ls-tree', '-r', '--name-only', 'origin/master');
    assert.match(tree, /ready\/2358-Coord-x\.md/);
    assert.doesNotMatch(tree, /in-progress\/2358-Coord-x\.md/);
  } finally {
    r.cleanup();
  }
});

test('2426 A1: --blocked-ok "<note>" claims through, keeps the LIVE line VERBATIM, records the Override', () => {
  const r = makeRepoWithPlans([
    openBlocker,
    { basename: '2358-Coord-x.md', bodyExtra: BLOCKED_BY_2357 },
  ]);
  try {
    const res = doAcquire(r.dir, '2358', {
      slug: '2358-Coord-x',
      host: 'H',
      'blocked-ok': 'working the un-blocked half — operator 2026-07-26',
    });
    assert.equal(res.won, true);
    assert.equal(res.projected, true);
    r.g('fetch', '-q', 'origin', 'master');
    const body = r.g('show', 'origin/master:docs/superpowers/plans/in-progress/2358-Coord-x.md');
    assert.match(body, /🔄 IN PROGRESS/);
    assert.match(
      body,
      /\*\*Blocked-by:\*\* plan 2357 — must land first\./,
      'a LIVE line stays verbatim on an override claim — the plan really IS part-blocked',
    );
    assert.match(
      body,
      /\*\*Override:\*\* claimed via `--blocked-ok`[\s\S]*working the un-blocked half/,
      'the note is the audit trail',
    );
  } finally {
    r.cleanup();
  }
});

test('2426 A2: a now-STALE Blocked-by is DROPPED by the claim itself (no --blocked-ok needed)', () => {
  const r = makeRepoWithPlans([
    shippedBlocker,
    { basename: '2408-Coord-y.md', bodyExtra: BLOCKED_BY_2357 },
  ]);
  try {
    const res = doAcquire(r.dir, '2408', { slug: '2408-Coord-y', host: 'H' });
    assert.equal(res.won, true);
    r.g('fetch', '-q', 'origin', 'master');
    const body = r.g('show', 'origin/master:docs/superpowers/plans/in-progress/2408-Coord-y.md');
    assert.doesNotMatch(body, /Blocked-by/, 'the dead line does not ride into in-progress/');
    assert.match(body, /🔄 IN PROGRESS/);
    assert.doesNotMatch(body, /--blocked-ok/, 'a stale line is not an override — no note recorded');
  } finally {
    r.cleanup();
  }
});

test('2426 A1: batch claim is gated too — one blocked member refuses the WHOLE batch, no ref leaks', () => {
  const r = makeRepoWithPlans([
    openBlocker,
    { basename: '1362-DQ-a.md' },
    { basename: '1365-Infra-b.md', bodyExtra: BLOCKED_BY_2357 },
  ]);
  try {
    assert.throws(
      () => doAcquireBatch(r.dir, ['1362', '1365'], { slug: 'batch-2026-07-26-x', host: 'H' }),
      /REFUSING this write[\s\S]*open blockers: 2357/,
    );
    // doAcquireBatch's releaseAll runs on a projection throw — the CLEAN member's ref must
    // not be stranded by its sibling's refusal.
    assert.equal(readHolder(r.dir, '1362'), null);
    assert.equal(readHolder(r.dir, '1365'), null);
    r.g('fetch', '-q', 'origin', 'master');
    const tree = r.g('ls-tree', '-r', '--name-only', 'origin/master');
    assert.doesNotMatch(tree, /in-progress\/1362-DQ-a\.md/, 'nothing half-projected');
  } finally {
    r.cleanup();
  }
});

test('2426 A2: batch claim drops a STALE line on the member that has one', () => {
  const r = makeRepoWithPlans([
    shippedBlocker,
    { basename: '1362-DQ-a.md' },
    { basename: '1365-Infra-b.md', bodyExtra: BLOCKED_BY_2357 },
  ]);
  try {
    const res = doAcquireBatch(r.dir, ['1362', '1365'], {
      slug: 'batch-2026-07-26-y',
      host: 'H',
    });
    assert.equal(res.won, true);
    r.g('fetch', '-q', 'origin', 'master');
    assert.doesNotMatch(
      r.g('show', 'origin/master:docs/superpowers/plans/in-progress/1365-Infra-b.md'),
      /Blocked-by/,
    );
  } finally {
    r.cleanup();
  }
});

// --- plan 2891 T5 item (3): freshen origin ONCE before the pin; release won refs on a THROW ---

test('plan 5741 task 3: doAcquireBatch claims NO member when one is held by a rival (one atomic push)', () => {
  const r = makeRepoWithPlans([
    { basename: '1362-DQ-a.md' },
    { basename: '1365-Infra-b.md' },
    { basename: '1366-Infra-c.md' },
  ]);
  try {
    // plan 2556: a batch is never claimed partly. Before plan 5741 a one-at-a-time loop had to
    // roll back every earlier win (plan 2891 T5 item (3)); the atomic push leaves none to undo.
    acquireRef(r.dir, {
      planId: '1366',
      message: 'claim plan=1366\nsession=RIVAL\nhost=RIVAL-HOST\niso=2026-08-05T00:00:00Z\n',
    });
    const res = doAcquireBatch(r.dir, ['1362', '1365', '1366'], {
      slug: 'batch-2026-08-05-throw',
      host: 'H',
    });
    assert.equal(res.won, false);
    assert.equal(res.lostOn, '1366');
    assert.equal(res.holder.sessionUuid, 'RIVAL');
    assert.equal(readClaimRefTip(r.dir, '1362'), null, '1362 was never pushed');
    assert.equal(readClaimRefTip(r.dir, '1365'), null, '1365 was never pushed');
  } finally {
    r.cleanup();
  }
});

test('plan 5741 task 3: a THROWN batch acquire releases only the members provably ours', () => {
  const r = makeRepoWithPlans([{ basename: '1362-DQ-a.md' }, { basename: '1365-Infra-b.md' }]);
  try {
    // The push landed but its status was lost AND the verification read failed: acquireAll
    // throws with our claims live on origin. doAcquireBatch must hand back every member whose
    // claim carries OUR session; a claim it cannot prove is ours is left alone.
    const landThenThrow = (dir, opts) => {
      const won = acquireAll(dir, opts);
      assert.equal(won.won, true);
      throw new Error('simulated lost push status');
    };
    assert.throws(
      () =>
        doAcquireBatch(
          r.dir,
          ['1362', '1365'],
          { slug: 'batch-2026-08-05-lease', host: 'H' },
          { acquireAll: landThenThrow },
        ),
      /simulated lost push status/,
    );
    assert.equal(readHolder(r.dir, '1362'), null, '1362 was released, not leaked');
    assert.equal(readHolder(r.dir, '1365'), null, '1365 was released, not leaked');
  } finally {
    r.cleanup();
  }
});

test('plan 5741 task 3: a THROWN batch acquire never releases a rival-held member', () => {
  const r = makeRepoWithPlans([{ basename: '1362-DQ-a.md' }, { basename: '1365-Infra-b.md' }]);
  try {
    acquireRef(r.dir, {
      planId: '1362',
      message: 'claim plan=1362\nsession=RIVAL\nhost=RIVAL-HOST\niso=2026-08-05T00:00:00Z\n',
    });
    assert.throws(
      () =>
        doAcquireBatch(
          r.dir,
          ['1362', '1365'],
          { slug: 'batch-2026-08-05-lease2', host: 'H' },
          {
            acquireAll: () => {
              throw new Error('simulated transient ref push failure');
            },
          },
        ),
      /simulated transient ref push failure/,
    );
    const holder = parseClaimMessage(readHolder(r.dir, '1362').body);
    assert.equal(holder.sessionUuid, 'RIVAL', "the rival's live claim survived the clean-up");
  } finally {
    r.cleanup();
  }
});

test('plan 2891 T5(3): the origin freshen runs BEFORE the eligibility pin, and exactly once per claim', () => {
  const r = makeRepoWithPlans([
    { basename: '1362-DQ-a.md' },
    { basename: '1365-Infra-b.md' },
    { basename: '1366-Infra-c.md' },
  ]);
  try {
    // The pin-once design (plan 2395) is preserved — the fetch is a strict PREFIX of it, never a
    // mid-flow re-resolution — so all the spy has to prove is ordering and arity.
    const seen = [];
    doAcquire(
      r.dir,
      '1362-DQ-a',
      { slug: '1362-DQ-a', 'lock-only': true },
      { freshenOrigin: (d) => seen.push(d) },
    );
    assert.deepEqual(seen, [r.dir], 'doAcquire freshens origin exactly once, for this checkout');

    // The batch path pins ONE sha for every member's body AND coord.config.json, so it needs the
    // same prefix freshen.
    const seenBatch = [];
    doAcquireBatch(
      r.dir,
      ['1365', '1366'],
      { slug: 'batch-2026-08-05-freshen', host: 'H', 'lock-only': true },
      { freshenOrigin: (d) => seenBatch.push(d) },
    );
    assert.deepEqual(seenBatch, [r.dir], 'doAcquireBatch freshens origin exactly once too');
  } finally {
    r.cleanup();
  }
});

// plan 5400 Phase 2 step B: the claim projection is ONE coordWrite (no disposable checkout, no
// private push/reset loop — the plan-4136/4249 push-timeout tests of runClaimProjectionRetryLoop
// retired with that loop). These drive the REAL projection through its front doors (doAcquire,
// projectClaim) against a scratch origin.

// A one-shot pre-push hook in `dir`: the FIRST push from that repo (the projection's lease push —
// acquireRef's ref push runs before it, so the hook skips any push not aimed at master) first
// lands a SIBLING commit on origin/master that adds a brand-new ready/ plan. The projection's
// lease is then stale, the primitive re-fetches and re-runs the whole projection on the sibling's
// tip — so BOTH authoritative plan files must survive on origin/master. Claim projection
// leaves the generated INDEX unchanged; the separate index builder owns its regeneration.
function installSiblingLandsFirstHook(r, siblingRel, siblingBody) {
  const marker = join(r.dir, '.git', 'sibling-landed');
  const script = join(r.dir, '.git', 'sibling-lands-first.mjs');
  writeFileSync(
    script,
    [
      "import { execFileSync } from 'node:child_process';",
      "import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';",
      "import { tmpdir } from 'node:os';",
      "import { dirname, join } from 'node:path';",
      `const marker = ${JSON.stringify(marker)};`,
      'if (existsSync(marker)) process.exit(0);',
      "const refs = readFileSync(0, 'utf8');",
      'if (!/ refs\\/heads\\/master /.test(refs)) process.exit(0);',
      "writeFileSync(marker, '1');",
      "const sib = mkdtempSync(join(tmpdir(), 'claim-sibling-'));",
      "const g = (...a) => execFileSync('git', ['-C', sib, ...a], { encoding: 'utf8' });",
      `execFileSync('git', ['clone', '-q', ${JSON.stringify(r.origin)}, sib]);`,
      "g('config', 'user.email', 's@s.s');",
      "g('config', 'user.name', 'S');",
      "g('config', 'commit.gpgsign', 'false');",
      `const rel = ${JSON.stringify(siblingRel)};`,
      'mkdirSync(dirname(join(sib, rel)), { recursive: true });',
      `writeFileSync(join(sib, rel), ${JSON.stringify(siblingBody)});`,
      "g('add', '--', rel);",
      "g('commit', '-qm', 'sibling: add a ready plan');",
      "g('push', '-q', 'origin', 'HEAD:master');",
      '',
    ].join('\n'),
  );
  const hook = join(r.dir, '.git', 'hooks', 'pre-push');
  mkdirSync(dirname(hook), { recursive: true });
  writeFileSync(
    hook,
    `#!/bin/sh\n'${process.execPath.replace(/\\/g, '/')}' '${script.replace(/\\/g, '/')}'\n`,
    { mode: 0o755 },
  );
}

test('plan 5400: a sibling landing mid-projection is absorbed — ONE projection commit on its tip, both plan files survive and INDEX is unchanged', () => {
  const r = makeRepoWithPlan({ full: true });
  try {
    const siblingRel = 'docs/superpowers/plans/ready/061-Infra-sibling.md';
    const siblingBody = [
      '---',
      'summary: "Sibling plan"',
      '---',
      '',
      '# 061',
      '',
      'Body.',
      '',
    ].join('\n');
    const originalPlan = r.g('show', `HEAD:${r.planRel}`);
    installSiblingLandsFirstHook(r, siblingRel, siblingBody);
    const res = doAcquire(r.dir, '050-Infra-foo', { slug: '050-Infra-foo', host: 'H' });
    assert.equal(res.won, true);
    assert.equal(res.projected, true);
    r.g('fetch', '-q', 'origin', 'master');
    const subjects = r.g('log', 'origin/master', '--format=%s').trim().split('\n');
    assert.match(subjects[0], /chore\(claim\): project 050-Infra-foo/);
    assert.equal(subjects[1], 'sibling: add a ready plan', 'the projection sits ON the sibling');
    assert.equal(subjects.filter((s) => /project 050-Infra-foo/.test(s)).length, 1);
    const projectedPlan = r.g(
      'show',
      'origin/master:docs/superpowers/plans/in-progress/050-Infra-foo.md',
    );
    assert.match(projectedPlan, /^\*\*Status:\*\* 🔄 IN PROGRESS/m);
    assert.ok(
      projectedPlan.includes(
        `**Previous status:** ${originalPlan.match(/^\*\*Status:\*\* (.*)$/m)[1]}\n`,
      ),
      'claim records the original status',
    );
    assert.equal(
      projectedPlan.replace(/^\*\*(?:Status|Previous status):\*\*.*\n/gm, '').trimEnd(),
      originalPlan.replace(/^\*\*Status:\*\*.*\n/m, '').trimEnd(),
      'claim preserves the original plan content outside the status transition',
    );
    assert.equal(r.g('ls-tree', '--name-only', 'origin/master', '--', r.planRel), '');
    assert.equal(r.g('show', `origin/master:${siblingRel}`), siblingBody);
    assert.equal(
      r.g('show', 'origin/master:docs/INDEX.md'),
      r.g('show', 'origin/master^:docs/INDEX.md'),
      'claim projection leaves INDEX unchanged from the sibling tip',
    );
    assert.match(r.g('log', '-1', '--format=%B', 'origin/master'), /Coord-Write: claim-plan/);
    assert.equal(existsSync(join(r.dir, '.claude', 'coord-worktree')), false);
  } finally {
    r.cleanup();
  }
});

// plan 4249 (kept across plan 5400): a push git reports as successful while origin never received
// the commit must throw `pushUnverified`, never report the claim projected. The push is
// redirected (remote.origin.pushurl) to a decoy clone; the fetch url stays the real origin.
test('plan 4249: a projection push that "succeeds" but never reached origin throws pushUnverified', () => {
  const r = makeRepoWithPlan({ full: true });
  const decoy = mkdtempSync(join(tmpdir(), 'claim-decoy-'));
  try {
    execFileSync('git', ['clone', '-q', '--bare', r.origin, decoy]);
    r.g('config', 'remote.origin.pushurl', decoy);
    const before = r.g('ls-remote', r.origin, 'refs/heads/master').trim();
    assert.throws(
      () =>
        projectClaim(r.dir, {
          planId: '050',
          slug: '050-Infra-foo',
          sessionNum: 1,
          host: 'H',
          date: '2026-10-27',
          seedWrite: 'no',
        }),
      (e) => e.pushUnverified === true,
    );
    assert.equal(r.g('ls-remote', r.origin, 'refs/heads/master').trim(), before);
  } finally {
    r.cleanup();
    rmSync(decoy, { recursive: true, force: true });
  }
});

// plan 4324: acquire moves the plan into in-progress/, so a waiting-blocked/ source's generated
// blockedBy/blockedReason frontmatter mirror is stripped in the same projection write (the
// Blocked-by LINE itself follows its own 2426 rules — kept verbatim here under --blocked-ok).
test('plan 4324: acquire from waiting-blocked/ strips the blockedBy/blockedReason mirror', () => {
  const r = makeRepoWithPlans([
    openBlocker,
    {
      folder: 'waiting-blocked',
      basename: '2358-Coord-x.md',
      bodyExtra: BLOCKED_BY_2357,
      // the fixture writes execModel as the last frontmatter line; ride the mirror keys in on it
      execModel:
        'sonnet\nblockedBy: ["[[2357-Pipe-blocker]]"]\nblockedReason: "plan 2357 — must land first."',
    },
  ]);
  try {
    const res = doAcquire(r.dir, '2358', {
      slug: '2358-Coord-x',
      host: 'H',
      'blocked-ok': 'plan 4324 test — operator 2026-09-28',
    });
    assert.equal(res.won, true);
    r.g('fetch', '-q', 'origin', 'master');
    const body = r.g('show', 'origin/master:docs/superpowers/plans/in-progress/2358-Coord-x.md');
    assert.match(body, /🔄 IN PROGRESS/);
    assert.doesNotMatch(
      body,
      /^blocked(By|Reason):/m,
      'the mirror does not ride into in-progress/',
    );
    assert.match(body, /^execModel: sonnet$/m, 'sibling frontmatter keys survive');
  } finally {
    r.cleanup();
  }
});

// --- plan 4502 S6: a --resume TAKEOVER rebinds the worktree's .owner -------------------------
// Before this, only cut-worktree wrote `.owner`, so a dead holder's trust-on-first-write binding
// survived the takeover and worktree-owner-guard denied every write the NEW holder made.
test("plan 4502 S6: acquire --resume releases the prior holder's .owner binding (takenOverFrom kept)", () => {
  const r = makeRepoWithPlan({ folder: 'in-progress', full: true });
  try {
    const wt = join(r.dir, '.claude', 'worktrees', '050-Infra-foo');
    mkdirSync(wt, { recursive: true });
    writeFileSync(
      join(wt, '.owner'),
      JSON.stringify({ host: 'H0', createdAt: '2026-10-01', sessionUuid: 'sess-DEAD' }),
    );
    const res = doAcquire(r.dir, '050-Infra-foo', {
      slug: '050-Infra-foo',
      host: 'H',
      resume: true,
    });
    assert.equal(res.resumed, true);
    assert.equal(res.ownerRebind, 'rebound');
    const owner = JSON.parse(readFileSync(join(wt, '.owner'), 'utf8'));
    assert.equal(owner.sessionUuid, null, 'the next first write re-binds the worktree');
    assert.equal(owner.takenOverFrom, 'sess-DEAD');
    assert.equal(owner.host, 'H0', 'the rest of the marker is preserved');
  } finally {
    r.cleanup();
  }
});

// plan 6924 (Design 1): a FRESH acquire from ready/ (not --resume) also rebinds a left-over
// work copy's `.owner`; a binding already equal to the claim's session is left byte-for-byte.
test("plan 6924: a fresh acquire from ready/ releases another session's .owner binding", () => {
  const r = makeRepoWithPlan({ folder: 'ready', full: true });
  try {
    const wt = join(r.dir, '.claude', 'worktrees', '050-Infra-foo');
    mkdirSync(wt, { recursive: true });
    writeFileSync(
      join(wt, '.owner'),
      JSON.stringify({ host: 'H0', createdAt: '2026-10-01', sessionUuid: 'sess-OLD' }),
    );
    const res = withCoordIdentityEnv({ COORD_SESSION_ID: 'sess-NEW' }, () =>
      doAcquire(r.dir, '050-Infra-foo', { slug: '050-Infra-foo', host: 'H' }),
    );
    assert.equal(res.resumed, false);
    assert.equal(res.ownerRebind, 'rebound');
    const owner = JSON.parse(readFileSync(join(wt, '.owner'), 'utf8'));
    assert.equal(owner.sessionUuid, null);
    assert.equal(owner.takenOverFrom, 'sess-OLD');
  } finally {
    r.cleanup();
  }
});

test('plan 6924: a fresh acquire leaves a work copy already bound to the new holder alone', () => {
  const r = makeRepoWithPlan({ folder: 'ready', full: true });
  try {
    const wt = join(r.dir, '.claude', 'worktrees', '050-Infra-foo');
    mkdirSync(wt, { recursive: true });
    const bytes = JSON.stringify({ host: 'H0', sessionUuid: 'sess-NEW' });
    writeFileSync(join(wt, '.owner'), bytes);
    const res = withCoordIdentityEnv({ COORD_SESSION_ID: 'sess-NEW' }, () =>
      doAcquire(r.dir, '050-Infra-foo', { slug: '050-Infra-foo', host: 'H' }),
    );
    assert.equal(res.ownerRebind, 'self');
    assert.equal(readFileSync(join(wt, '.owner'), 'utf8'), bytes);
  } finally {
    r.cleanup();
  }
});

// Plan 5394: no repository or claim write is needed to reject malformed argv.
test('strict argv: claim-plan refuses contradictory modes and malformed authorization notes', () => {
  for (const [args, message] of [
    [['acquire', '050', '--resume', '--lock-only'], /--resume.*--lock-only.*mutually exclusive/],
    ...['stub-ok', 'blocked-ok', 'override-batch-solo'].flatMap((flag) => [
      [['acquire', '050', `--${flag}`, '--force'], new RegExp(`invalid --${flag}`)],
      [['acquire', '050', `--${flag}`, '  '], new RegExp(`--${flag}.*missing its value`)],
      [['acquire', '050', `--${flag}`], new RegExp(`--${flag}.*missing its value`)],
    ]),
  ]) {
    const result = spawnSync(process.execPath, [CLAIM_PLAN_CLI, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, message);
  }
});

test('R3-5: resume without demotions does not inspect unrelated claim refs', () => {
  const r = makeRepoWithPlan({ folder: 'in-progress', full: true });
  const errors = [];
  const previous = console.error;
  try {
    const sha = r.g('commit-tree', r.g('mktree').trim(), '-m', 'unreadable unrelated claim').trim();
    r.g('update-ref', claimRef('999'), sha);
    r.g('push', '-q', 'origin', claimRef('999'));
    console.error = (...args) => errors.push(args.join(' '));
    const result = projectClaim(r.dir, {
      planId: '050',
      slug: '050-Infra-foo',
      sessionNum: 1,
      host: 'H',
      date: '2026-10-28',
      seedWrite: 'no',
      resume: true,
    });
    assert.deepEqual(result.demotedRowSlugs, []);
    assert.deepEqual(
      errors.filter((line) => line.includes('PAUSED intent unavailable')),
      [],
    );
  } finally {
    console.error = previous;
    r.cleanup();
  }
});

for (const remote of ['false', 'true'])
  test(`5529: acquire cloud=${remote} resets only a local counter`, () => {
    const r = makeRepoWithPlan({
      full: true,
      frontmatterLines: [
        'summary: Foo plan',
        'stage: specced',
        'specReview: abc1234',
        'cloudHandbacks: 2',
      ],
      bodyExtra: '## Cloud hand-backs\n\n- now session ready/ — needs local work\n',
    });
    const previous = process.env.CLAUDE_CODE_REMOTE;
    try {
      process.env.CLAUDE_CODE_REMOTE = remote;
      const result = doAcquire(r.dir, '050-Infra-foo', { slug: '050-Infra-foo', host: 'H' });
      assert.equal(result.won, true);
      assert.equal(result.projected, true);
      r.g('fetch', '-q', 'origin', 'master');
      const body = r.g('show', 'origin/master:docs/superpowers/plans/in-progress/050-Infra-foo.md');
      if (remote === 'true') assert.match(body, /cloudHandbacks: 2/);
      else assert.doesNotMatch(body, /cloudHandbacks:/);
      assert.match(body, /now session ready\/ — needs local work/);
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_CODE_REMOTE;
      else process.env.CLAUDE_CODE_REMOTE = previous;
      r.cleanup();
    }
  });
