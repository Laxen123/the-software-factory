// New paired real-Git coverage: CAS, create-only import preservation, ref faults and restartable view safety require actual refs/indexes.
import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  symlinkSync,
  rmdirSync,
  existsSync,
  utimesSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { hostname as osHostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import { makeIsolatedRepo } from '../test-helpers/isolated-plan-repo.mjs';
import { git, publishToRef } from './coord-git.mjs';
import { atomicWriteTextSync } from './atomic-write.mjs';
import { ioFromReader } from './tree-io.mjs';
// front-door-ok: these are the public cutover/control-plane APIs used by the CLI and documented migration tail.
import {
  importPlanStore,
  readPlanSnapshot,
  planStoreWrite,
  refreshPlanView,
  reconcilePlanStore,
  updatePlanStoreManifest,
  PLANS_REF,
  planStoreStatus,
  main,
  frozenProjectionFilter,
  storedRecordText,
} from './plan-store-ref.mjs';
import {
  PLAN,
  BOARD,
  TEXT,
  fixture,
  imported,
  retire,
} from '../test-helpers/plan-store-ref-fixtures.mjs';
// Split under the 160 s per-file budget (plan 8063): the plan 6315 record-index tests are in
// plan-store-ref.record-index.test.mjs and the plan 6903/7000 view-folder tests in
// plan-store-ref.view-folders.test.mjs; the shared real-Git fixture is in
// ../test-helpers/plan-store-ref-fixtures.mjs.

test('coord entry modules initialize when imported first in a fresh process', () => {
  for (const module of ['coord-git.mjs', 'claim-plan.mjs']) {
    const url = new URL(module, import.meta.url).href;
    const result = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', `await import(${JSON.stringify(url)})`],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    assert.ifError(result.error);
    assert.doesNotMatch(result.stderr, /before initialization/, module);
    assert.equal(result.status, 0, result.stderr);
  }
});

test('frozen projection fails closed across lanes and board paths when config normalization fails', () => {
  for (const [handoffDir, boardPath] of [
    [undefined, 'handoff-board.md'],
    ['', 'handoff-board.md'],
    [42, 'handoff-board.md'],
    ['docs/handoff/', 'docs/handoff/board.md'],
    ['docs/handoff//', 'docs/handoff/board.md'],
  ]) {
    const raw = {
      planStore: { authority: 'coord/plans' },
      lanes: { ready: 'ready' },
      handoffDir,
      handoffLayout: 'bogus',
    };
    const reader = {
      read: (path) => (path === 'coord.config.json' ? JSON.stringify(raw) : null),
    };
    assert.throws(() => ioFromReader(reader).config(), /invalid handoffLayout/);
    const frozen = frozenProjectionFilter(reader);
    for (const [path, expected] of [
      ['docs/superpowers/plans/ready/x.md', true],
      ['docs/superpowers/plans/in-progress/y.md', true],
      ['handoff-board.md', boardPath === 'handoff-board.md'],
      ['docs/handoff/board.md', boardPath === 'docs/handoff/board.md'],
      ['/board.md', false],
      ['wiki/x.md', false],
      ['docs/handoff/sessions/a.md', false],
    ]) {
      assert.equal(frozen(path), expected, `${path} (handoffDir: ${handoffDir})`);
    }
  }
});

test('drift accepts only the frozen tree or complete phase2 retirement and names repairs', () => {
  for (const scenario of [
    'partial-plan',
    'partial-board',
    'edited',
    'force-added',
    'new-plan',
    'premature',
  ]) {
    const f = fixture();
    try {
      imported(f);
      if (scenario !== 'premature')
        updatePlanStoreManifest(f.dir, { phase2Complete: true, evidence: { fixture: true } });
      const before = planStoreStatus(f.dir);
      assert.equal(before.legacyView, 'frozen');
      assert.equal(before.drift, null);
      if (scenario === 'edited') {
        f.put(PLAN, 'edited projection\n');
        f.g('add', PLAN);
        f.g('commit', '-qm', 'edit projection');
        f.g('push', '-q', 'origin', 'master');
      } else {
        retire(
          f,
          scenario === 'partial-plan'
            ? [PLAN]
            : scenario === 'partial-board'
              ? [BOARD]
              : [PLAN, BOARD],
        );
        if (['force-added', 'new-plan'].includes(scenario)) {
          const added =
            scenario === 'force-added' ? PLAN : 'docs/superpowers/plans/ready/002-Fake.md';
          f.put(added, scenario === 'force-added' ? TEXT : '# Fake\n');
          f.g('add', '-f', added);
          f.g('commit', '-qm', 'force-add projection');
          f.g('push', '-q', 'origin', 'master');
        }
      }
      const status = planStoreStatus(f.dir);
      assert.equal(status.drift.code, 'legacy-authority-drift', scenario);
      assert.match(status.drift.message, /git rm --cached --/);
      assert.match(status.drift.message, /phase2Complete: true/);
      assert.ok(status.drift.changedPaths.length > 0);
      for (const path of status.drift.changedPaths) assert.ok(status.drift.message.includes(path));
      assert.throws(() => readPlanSnapshot(f.dir), { code: 'legacy-authority-drift' });
      assert.equal(status.sha, before.sha, 'no manifest mutation or migration');
    } finally {
      f.cleanup();
    }
  }
});

test('retired MAIN refresh writes ignored views without staging and preserves local/index conflicts', () => {
  const frozenBoard =
    '# Full board\n<!-- BOARD-START -->\n' +
    '| Worktree | Branch tip | State | Plan / claim | Last touched | Resume |\n' +
    '|---|---|---|---|---|---|\n<!-- BOARD-END -->\n';
  const f = fixture({ [BOARD]: frozenBoard });
  try {
    imported(f);
    updatePlanStoreManifest(f.dir, { phase2Complete: true, evidence: { fixture: true } });
    // Capture a genuine generated board baseline, then exercise a first refresh
    // after retirement without local provenance (as in a fresh clone).
    rmSync(join(f.dir, '.git', 'plan-view.json'), { force: true });
    f.put(BOARD, frozenBoard);
    retire(f);
    const status = planStoreStatus(f.dir);
    assert.equal(status.legacyView, 'retired');
    assert.equal(status.drift, null);
    assert.equal(readPlanSnapshot(f.dir).readPlan('001').text, TEXT);
    const authoritySha = status.sha;
    const masterSha = status.policySha;
    const cli = (command, ...args) =>
      spawnSync(
        process.execPath,
        [
          fileURLToPath(new URL('../plan-store-ref.mjs', import.meta.url)),
          command,
          '--repo',
          f.dir,
          ...args,
        ],
        { encoding: 'utf8' },
      );
    const refreshed = cli('refresh', '--main');
    assert.equal(refreshed.status, 0, refreshed.stderr);
    assert.equal(JSON.parse(refreshed.stdout).ok, true);
    const generated = readFileSync(join(f.dir, PLAN), 'utf8');
    assert.match(generated, /\*\*Status:\*\* 📋 READY/);
    assert.ok(generated.endsWith('An  intentionally   spaced line.\n'));
    assert.equal(readPlanSnapshot(f.dir).readPlan('001').text, TEXT);
    assert.match(readFileSync(join(f.dir, BOARD), 'utf8'), /<!-- BOARD-START -->/);
    assert.deepEqual(f.g('check-ignore', PLAN, BOARD).trim().split('\n'), [PLAN, BOARD]);
    assert.equal(f.g('diff', '--cached', '--name-only'), '');
    assert.equal(f.g('ls-files', '--', PLAN, BOARD), '');
    // Ignored local edits have no git-status entry; content/provenance still protects them.
    f.put(PLAN, 'foreign ignored edit\n');
    const conflict = cli('refresh', '--main');
    assert.equal(conflict.status, 1, conflict.stderr);
    assert.match(conflict.stderr, /view-conflict.*001-One.md/);
    assert.equal(readFileSync(join(f.dir, PLAN), 'utf8'), 'foreign ignored edit\n');
    f.g('add', '-f', PLAN);
    const staged = f.g('show', `:${PLAN}`);
    f.put(PLAN, generated); // disk equals desired; the staged foreign bytes must survive.
    assert.equal(refreshPlanView(f.dir).ok, true);
    assert.equal(f.g('show', `:${PLAN}`), staged);
    planStoreWrite(f.dir, {
      tool: 'fixture',
      message: 'edit',
      refresh: false,
      mutate: () => ({ [PLAN]: `${TEXT}Authoritative update\n` }),
    });
    assert.throws(() => refreshPlanView(f.dir), { code: 'view-conflict' });
    assert.equal(f.g('show', `:${PLAN}`), staged);
    assert.equal(readFileSync(join(f.dir, PLAN), 'utf8'), generated);
    f.g('reset', '-q', 'HEAD', '--', PLAN);
    // A force-added path absent from both the import and store is also protected.
    const extra = 'docs/superpowers/plans/ready/003-Staged.md';
    f.put(extra, '# Staged addition\n');
    f.g('add', '-f', extra);
    assert.throws(
      () => refreshPlanView(f.dir),
      (error) => error.code === 'view-conflict' && error.conflicts.includes(extra),
    );
    assert.equal(f.g('show', `:${extra}`), '# Staged addition\n');
    f.g('reset', '-q', 'HEAD', '--', extra);
    assert.equal(refreshPlanView(f.dir).ok, true);
    assert.equal(f.g('diff', '--cached', '--name-only'), '');
    // Missing ignored views regenerate as well.
    rmSync(join(f.dir, PLAN));
    rmSync(join(f.dir, BOARD));
    assert.equal(cli('refresh', '--main').status, 0);
    assert.ok(existsSync(join(f.dir, PLAN)) && existsSync(join(f.dir, BOARD)));
    const retired = cli('restore-view');
    assert.equal(retired.status, 1);
    assert.match(retired.stderr, /nothing-to-restore.*retired/);
    assert.equal(f.g('rev-parse', 'origin/master').trim(), masterSha);
    assert.notEqual(
      planStoreStatus(f.dir).sha,
      authoritySha,
      'only the explicit store edit changed authority',
    );
    assert.equal(planStoreStatus(f.dir).drift, null);
  } finally {
    f.cleanup();
  }
});

test('retired copied CLI reads, claims and moves authority without resurrecting master projections', () => {
  const f = makeIsolatedRepo({
    prefix: 'retired-plan-store',
    basename: '001-Infra-one.md',
    body:
      '---\nstage: specced\nspecReview: exempt-mechanical\ncloudExec: true\n---\n' +
      '> 🟩 **SEED-WRITE: NO** — fixture.\n\n> 💰 **Cost forecast:** $0 — fixture.\n\n# One\n',
    coordConfig: { handoffDir: 'docs/handoff', planStore: { authority: 'coord/plans' } },
  });
  try {
    const run = (name, ...args) => {
      const tool = name === 'plan-store-ref.mjs' ? join(f.scriptsDir, name) : f.toolPath(name);
      const result = spawnSync(process.execPath, [tool, ...args], {
        cwd: f.dir,
        encoding: 'utf8',
        env: { ...process.env, COORD_SESSION_ID: 'retired-fixture-owner' },
      });
      assert.equal(result.status, 0, `${name}: ${result.stderr}\n${result.stdout}`);
      return result.stdout;
    };
    mkdirSync(join(f.dir, 'docs/handoff'), { recursive: true });
    writeFileSync(
      join(f.dir, BOARD),
      '<!-- BOARD-START -->\n' +
        '| Worktree | Branch tip | State | Plan / claim | Last touched | Resume |\n' +
        '|---|---|---|---|---|---|\n<!-- BOARD-END -->\n',
    );
    f.g('add', BOARD);
    f.g('commit', '-qm', 'board metadata');
    f.g('push', '-q', 'origin', 'master');
    const source = f.g('rev-parse', 'HEAD').trim();
    run('plan-store-ref.mjs', 'import', '--ready', '--code-land-sha', source);
    run('plan-store-ref.mjs', 'finalize', '--evidence', '{"fixture":true}');
    writeFileSync(
      join(f.dir, '.gitignore'),
      '/docs/superpowers/plans/**\n/docs/handoff/board.md\n',
    );
    f.g('rm', '--cached', '--', f.srcRel, BOARD);
    f.g('add', '.gitignore');
    f.g('commit', '-qm', 'retire projections');
    f.g('push', '-q', 'origin', 'master');
    // Neither missing nor forged on-disk views influence public operations.
    rmSync(join(f.dir, f.srcRel));
    rmSync(join(f.dir, BOARD));
    assert.equal(JSON.parse(run('plan-store-ref.mjs', 'read', '001')).plan.statusFolder, 'ready');
    writeFileSync(join(f.dir, f.srcRel), '# Forged ignored projection\n');
    const claimed = JSON.parse(
      run('claim-plan.mjs', 'acquire', '001', '--slug', '001-Infra-one', '--host', 'fixture'),
    );
    assert.equal(claimed.won, true);
    assert.equal(readPlanSnapshot(f.dir).readPlan('001').statusFolder, 'in-progress');
    assert.equal(JSON.parse(run('claim-plan.mjs', 'status', '001')).youAreHolder, true);
    run('move-plan.mjs', '001', 'ready');
    const snapshot = readPlanSnapshot(f.dir);
    assert.equal(snapshot.readPlan('001').statusFolder, 'ready');
    assert.doesNotMatch(snapshot.readPlan('001').text, /Forged/);
    assert.equal(planStoreStatus(f.dir).legacyView, 'retired');
    assert.equal(f.g('ls-tree', '-r', '--name-only', 'origin/master', '--', f.srcRel, BOARD), '');
    assert.equal(f.g('diff', '--cached', '--name-only'), '');
  } finally {
    f.cleanup();
  }
});

test('public CLI refuses misspelled flags, missing values and invalid arity before any repository read', () => {
  for (const args of [
    ['list', '--reayd'],
    ['import', '--code-land-sha'],
    ['read'],
    ['status', 'extra'],
  ]) {
    assert.throws(() => main(args), /plan-store|flag|argument|requires|value/i);
  }
});

test('a refused publication throws for every write API and leaves the authority unchanged', () => {
  const f = fixture();
  try {
    imported(f);
    const before = readPlanSnapshot(f.dir).sha;
    const expectedTip = '0'.repeat(40);
    for (const attempt of [
      () =>
        planStoreWrite(f.dir, {
          expectedTip,
          tool: 'fixture',
          message: 'refused edit',
          mutate: () => ({ [PLAN]: 'not published\n' }),
        }),
      () => importPlanStore(f.dir, { expectedTip, codeLandSha: f.source }),
      () => reconcilePlanStore(f.dir, { expectedTip }),
      () => updatePlanStoreManifest(f.dir, { expectedTip, evidence: { fixture: true } }),
    ])
      assert.throws(attempt, { code: 'publication-refused' });
    assert.equal(readPlanSnapshot(f.dir).sha, before);
  } finally {
    f.cleanup();
  }
});

test('an interrupted view resumes from complete atomic files and refuses symlink ancestors', (t) => {
  const f = fixture();
  try {
    imported(f);
    planStoreWrite(f.dir, {
      message: 'edit',
      tool: 'fixture',
      refresh: false,
      mutate: () => ({ [PLAN]: `${TEXT}New authoritative\n` }),
    });
    assert.throws(
      () =>
        refreshPlanView(f.dir, {
          writeText(path, text) {
            atomicWriteTextSync(path, text);
            if (path === join(f.dir, PLAN))
              throw new Error('interrupted after atomic file replace');
          },
        }),
      /interrupted after atomic file replace/,
    );
    assert.equal(readFileSync(join(f.dir, PLAN), 'utf8'), `${TEXT}New authoritative\n`);
    assert.equal(refreshPlanView(f.dir).ok, true);
    const external = join(f.root, 'foreign');
    mkdirSync(external);
    const foreign = join(external, '001-One.md');
    writeFileSync(foreign, `${TEXT}New authoritative\n`);
    rmSync(join(f.dir, PLAN));
    rmdirSync(dirname(join(f.dir, PLAN)));
    try {
      symlinkSync(
        external,
        dirname(join(f.dir, PLAN)),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
    } catch (error) {
      if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) {
        t.skip('host cannot create a directory symlink');
        return;
      }
      throw error;
    }
    assert.throws(() => refreshPlanView(f.dir), { code: 'unsafe-view-path' });
    assert.equal(readFileSync(foreign, 'utf8'), `${TEXT}New authoritative\n`);
  } finally {
    f.cleanup();
  }
});

test('atomic import preserves exact text, metadata, leading zeros, collision records and support authority; repeat adopts winner', () => {
  const f = fixture({
    'docs/superpowers/plans/archive/123-Old.md': '# Old\n',
    'docs/superpowers/plans/archive/123-Other.md': '# Other\n',
    'docs/PLANS-INDEX.md':
      '- `123-Old.md` — archived 2026-09-01, reviewed branch tip `1111111111111111111111111111111111111111`. Preserved closure note.\n',
    'docs/superpowers/plans/archive/2026-05-17-legacy.md': '# Dateless id\n',
    'docs/superpowers/plans/parked/country-fixture/777-Nested.md': '# Nested\n',
  });
  try {
    const result = imported(f);
    const snapshot = readPlanSnapshot(f.dir);
    assert.equal(snapshot.source, 'plans');
    assert.equal(snapshot.readPlan('001').text, TEXT);
    assert.equal(snapshot.readPlan('001').metadata.archiveNote, 'historical evidence');
    assert.equal(
      snapshot.readPlan('001').originalBlobOid,
      f.g('rev-parse', `${f.source}:${PLAN}`).trim(),
    );
    const historical = snapshot.readPlan('docs/superpowers/plans/archive/123-Old.md');
    assert.equal(historical.text, '# Old\n');
    assert.equal(historical.metadata.archivedAt, '2026-09-01');
    assert.equal(historical.metadata.reviewedBranchTip, '1111111111111111111111111111111111111111');
    assert.equal(historical.metadata.mergedSha, undefined);
    assert.equal(historical.metadata.archiveNote, 'Preserved closure note.');
    assert.equal(
      snapshot.readPlan('docs/superpowers/plans/archive/123-Other.md').metadata.archivedAt,
      f.g('show', '-s', '--format=%cs', f.source).trim(),
    );
    assert.equal(snapshot.readPlan('001').id, '001');
    assert.equal(snapshot.listPlans().length, 5);
    assert.equal(snapshot.readPlan('777').statusFolder, 'parked');
    assert.equal(
      snapshot.ownsPath('docs/superpowers/plans/parked/country-fixture/999-Missing.md'),
      true,
    );
    assert.equal(
      snapshot.io.read('docs/superpowers/plans/parked/country-fixture/999-Missing.md'),
      null,
    );
    assert.throws(() => snapshot.readPlan('123'), { code: 'ambiguous-plan' });
    assert.equal(snapshot.listPlans().filter((r) => r.key.startsWith('legacy-')).length, 3);
    assert.equal(
      snapshot.io.read('docs/superpowers/plans/batches/support.md'),
      '# Support stays master\n',
    );
    assert.equal(snapshot.io.config().handoffDir, 'docs/handoff');
    assert.equal(snapshot.io.read(BOARD), '# Full board\n\n| Entire | retained |\n');
    assert.equal(snapshot.manifest.phase2Complete, false);
    const cli = JSON.parse(
      execFileSync(
        process.execPath,
        [
          fileURLToPath(new URL('../plan-store-ref.mjs', import.meta.url)),
          'read',
          '001',
          '--repo',
          f.dir,
        ],
        { encoding: 'utf8' },
      ),
    );
    assert.equal(cli.source, 'plans');
    assert.equal(cli.plan.text, TEXT);
    assert.equal(f.g('rev-parse', 'origin/master').trim(), f.source);
    const again = imported(f);
    assert.equal(again.adopted, true);
    assert.equal(again.sha, result.sha);
  } finally {
    f.cleanup();
  }
});

test('bounded cursor checkpoints each 25 records; resume reuses its one prepared inventory and exact source', () => {
  const extra = Object.fromEntries(
    Array.from({ length: 78 }, (_, i) => [
      `docs/superpowers/plans/archive/${String(i + 100).padStart(3, '0')}-History.md`,
      `# History ${i}\n`,
    ]),
  );
  const f = fixture(extra);
  try {
    assert.throws(
      () =>
        imported(f, {
          onCheckpoint() {
            throw new Error('operator interruption');
          },
        }),
      /operator interruption/,
    );
    const checkpoint = JSON.parse(
      readFileSync(join(f.dir, '.scratch/plan-store-import.json'), 'utf8'),
    );
    assert.equal(checkpoint.processed, 25);
    assert.equal(checkpoint.total, 79);
    assert.equal(checkpoint.records, undefined);
    assert.equal(checkpoint.errors, undefined);
    const checkpointPath = join(f.dir, '.scratch/plan-store-import.json');
    const inventoryPath = `${checkpointPath}.inventory.json`;
    const inventoryBytes = readFileSync(inventoryPath, 'utf8');
    const inventory = JSON.parse(inventoryBytes);
    assert.equal(inventory.records.length, 79);
    assert.equal(inventory.identity.sourceMasterSha, f.source);
    assert.equal(inventory.identity.codeLandSha, f.source);
    assert.ok(Buffer.byteLength(JSON.stringify(checkpoint)) < 1500);
    assert.equal(readPlanSnapshot(f.dir).source, 'legacy');
    f.put('unrelated.txt', 'unrelated master support\n');
    f.g('add', 'unrelated.txt');
    f.g('commit', '-qm', 'unrelated');
    f.g('push', '-q', 'origin', 'master');
    const resumedAt = [];
    const result = imported(f, {
      _git(dir, args, opts) {
        // Archive enrichment is part of preparation, already durable in the inventory.
        assert.notEqual(args[0], 'log', 'resume must not repeat archive preparation');
        return git(dir, args, opts);
      },
      onCheckpoint({ processed }) {
        resumedAt.push(processed);
        assert.equal(readFileSync(inventoryPath, 'utf8'), inventoryBytes);
        assert.ok(readFileSync(checkpointPath).length < 1500);
      },
    });
    assert.deepEqual(resumedAt, [50, 75]);
    assert.equal(result.manifest.sourceMasterSha, f.source);
    assert.equal(readPlanSnapshot(f.dir).listPlans().length, 79);
    assert.ok(readFileSync(checkpointPath).length < 1500);
    assert.equal(imported(f).sha, result.sha);
  } finally {
    f.cleanup();
  }
});

test('resume refuses changed recipe/source and damaged inventory; legacy embedded prefixes migrate only after exact verification', () => {
  const f = fixture(
    Object.fromEntries(
      Array.from({ length: 28 }, (_, i) => [
        `docs/superpowers/plans/archive/${100 + i}-History.md`,
        `# History ${i}\n`,
      ]),
    ),
  );
  try {
    assert.throws(
      () =>
        imported(f, {
          onCheckpoint() {
            throw new Error('interrupted');
          },
        }),
      /interrupted/,
    );
    const checkpointPath = join(f.dir, '.scratch/plan-store-import.json');
    const inventoryPath = `${checkpointPath}.inventory.json`;
    const inventoryBytes = readFileSync(inventoryPath, 'utf8');
    const checkpoint = JSON.parse(readFileSync(checkpointPath, 'utf8'));
    assert.throws(() => imported(f, { codeLandSha: 'another-code-land' }), {
      code: 'import-recipe-changed',
    });
    writeFileSync(inventoryPath, `${inventoryBytes}\n`);
    assert.throws(() => imported(f), { code: 'malformed-checkpoint' });
    writeFileSync(inventoryPath, inventoryBytes);
    f.put('unrelated.txt', 'new snapshot\n');
    f.g('add', 'unrelated.txt');
    f.g('commit', '-qm', 'another snapshot');
    assert.throws(() => imported(f, { sourceRef: 'HEAD' }), { code: 'import-source-changed' });
    const legacy = {
      schemaVersion: 1,
      sourceMasterSha: f.source,
      processed: 25,
      records: JSON.parse(inventoryBytes).records.slice(0, 25),
      errors: [],
      stage: 'inventory',
    };
    const originalText = legacy.records[0].text;
    legacy.records[0].text = 'wrong source';
    writeFileSync(checkpointPath, JSON.stringify(legacy));
    assert.throws(() => imported(f), { code: 'malformed-checkpoint' });
    legacy.records[0].text = originalText;
    writeFileSync(checkpointPath, JSON.stringify(legacy));
    const result = imported(f);
    assert.equal(result.manifest.sourceMasterSha, f.source);
    const migrated = JSON.parse(readFileSync(checkpointPath, 'utf8'));
    assert.equal(migrated.checkpointVersion, checkpoint.checkpointVersion);
    assert.equal(migrated.records, undefined);
    assert.equal(readPlanSnapshot(f.dir).listPlans().length, 29);
  } finally {
    f.cleanup();
  }
});

test('CAS replays virtual mutation, move retains stable identity, authoritative absence never resurrects legacy record', () => {
  const f = fixture();
  try {
    imported(f);
    let raced = false;
    const moved = 'docs/superpowers/plans/in-progress/001-SOL-One.md';
    const result = planStoreWrite(f.dir, {
      message: 'move',
      tool: 'fixture',
      refresh: false,
      mutate(reader) {
        if (!raced) {
          raced = true;
          planStoreWrite(f.dir, {
            message: 'board race',
            tool: 'fixture',
            refresh: false,
            mutate: (other) => ({ [BOARD]: `${other.read(BOARD)}Rival\n` }),
          });
        }
        return { [PLAN]: null, [moved]: reader.read(PLAN) };
      },
    });
    assert.ok(result.attempts >= 2);
    const current = readPlanSnapshot(f.dir, {
      plansSha: result.sha,
      policyRef: result.policySha,
      fetch: false,
    });
    assert.equal(current.readPlan('001').path, moved);
    assert.equal(current.readPlan('001').originalPath, PLAN);
    assert.match(current.io.read(BOARD), /Rival/);
    assert.equal(current.io.read(PLAN), null);
    assert.equal(f.g('rev-parse', 'origin/master').trim(), f.source);
    assert.equal(readPlanSnapshot(f.dir, { historicalRef: f.source }).io.read(PLAN), TEXT);
    planStoreWrite(f.dir, {
      message: 'delete',
      tool: 'fixture',
      refresh: false,
      mutate: () => ({ [moved]: null }),
    });
    assert.equal(readPlanSnapshot(f.dir).readPlan('001'), null);
  } finally {
    f.cleanup();
  }
});

test('plan reads retry ref-update races for both master and plans fetches', () => {
  const f = fixture();
  try {
    imported(f);
    const attempts = { master: 0, 'coord/plans': 0 };
    const racing = (dir, args, opts) => {
      if (args[0] === 'fetch') {
        for (const target of Object.keys(attempts)) {
          if (!args.includes(`+refs/heads/${target}:refs/remotes/origin/${target}`)) continue;
          attempts[target] += 1;
          if (attempts[target] === 1) {
            const message = `error: fetching ref refs/remotes/origin/${target} failed: incorrect old value provided`;
            throw Object.assign(new Error(message), { stderr: message });
          }
        }
      }
      return git(dir, args, opts);
    };
    const snapshot = readPlanSnapshot(f.dir, { _git: racing });
    assert.equal(snapshot.readPlan('001').text, TEXT);
    // Plan 6083: both refs ride ONE fetch. Its first try races on master, its second on the
    // plans ref, its third lands: three fetches carried master, two carried the plans ref.
    assert.deepEqual(attempts, { master: 3, 'coord/plans': 2 });
  } finally {
    f.cleanup();
  }
});

test('plan reads do not retry a missing-ref fetch error when the remote plans ref exists', () => {
  const f = fixture();
  try {
    imported(f);
    let attempts = 0;
    let probes = 0;
    const missing = (dir, args, opts) => {
      if (
        args[0] === 'fetch' &&
        args.includes('+refs/heads/coord/plans:refs/remotes/origin/coord/plans')
      ) {
        attempts += 1;
        const message = "fatal: couldn't find remote ref refs/heads/coord/plans";
        throw Object.assign(new Error(message), { stderr: message });
      }
      if (args[0] === 'ls-remote') probes += 1;
      return git(dir, args, opts);
    };
    assert.throws(() => readPlanSnapshot(f.dir, { _git: missing }), { code: 'fetch-fault' });
    // Plan 6083: the combined master+plans fetch fails once, then the separate plans fetch fails
    // once and is classified; neither is retried.
    assert.equal(attempts, 2);
    assert.equal(probes, 1);
  } finally {
    f.cleanup();
  }
});

test('whole remote absence differs from unfetched remote, transport fault, malformed and incomplete stores', () => {
  const f = fixture();
  try {
    assert.equal(readPlanSnapshot(f.dir).source, 'legacy');
    imported(f);
    f.g('update-ref', '-d', 'refs/remotes/origin/coord/plans');
    assert.throws(() => readPlanSnapshot(f.dir, { fetch: false }), { code: 'unfetched-ref' });
    const offline = (dir, args, opts) => {
      if (args[0] === 'ls-remote' || args[0] === 'fetch') throw new Error('network unavailable');
      return git(dir, args, opts);
    };
    assert.throws(() => readPlanSnapshot(f.dir, { _git: offline }), { code: 'fetch-fault' });
    publishToRef({
      repoDir: f.dir,
      ref: 'coord/broken',
      message: 'broken',
      tool: 'fixture',
      preserveFormatting: true,
      mutate: () => ({ 'wrong.json': '{}' }),
    });
    assert.throws(() => readPlanSnapshot(f.dir, { ref: 'coord/broken' }), {
      code: 'malformed-store',
    });
    imported(f, {
      ref: 'coord/incomplete',
      ready: false,
      checkpointPath: join(f.root, 'incomplete.json'),
    });
    assert.throws(() => readPlanSnapshot(f.dir, { ref: 'coord/incomplete' }), {
      code: 'incomplete-store',
    });
  } finally {
    f.cleanup();
  }
});

test('plan transition and delivery receipt share one CAS; repeat is a no-op and conflicting evidence refuses', () => {
  const f = fixture();
  try {
    imported(f);
    const archived = 'docs/superpowers/plans/archive/001-One.md';
    const receipt = {
      key: `land:fixture:${f.source}`,
      value: { mergeSha: f.source, slug: 'fixture' },
    };
    const options = {
      message: 'archive with receipt',
      tool: 'fixture',
      refresh: false,
      receipt,
      mutate: (reader) => ({ [PLAN]: null, [archived]: reader.read(PLAN) }),
    };
    const result = planStoreWrite(f.dir, options);
    const snapshot = readPlanSnapshot(f.dir);
    assert.equal(snapshot.sha, result.sha);
    assert.equal(snapshot.readPlan('001').path, archived);
    assert.deepEqual(snapshot.manifest.receipts[receipt.key], receipt.value);
    const repeated = planStoreWrite(f.dir, {
      ...options,
      mutate() {
        throw new Error('receipt must suppress mutation replay');
      },
    });
    assert.equal(repeated.sha, result.sha);
    assert.equal(repeated.noop, true);
    assert.throws(
      () =>
        planStoreWrite(f.dir, {
          ...options,
          receipt: { ...receipt, value: { mergeSha: 'different' } },
        }),
      { code: 'receipt-conflict' },
    );
  } finally {
    f.cleanup();
  }
});

test('import records a frozen legacy fingerprint; reconcile is explicit before ready, completion is separate', () => {
  const f = fixture();
  try {
    imported(f, { ready: false });
    const importedStatus = planStoreStatus(f.dir);
    assert.equal(importedStatus.manifest.stage, 'imported');
    assert.equal(importedStatus.manifest.ready, false);
    assert.equal(importedStatus.drift, null);
    assert.throws(() => readPlanSnapshot(f.dir), { code: 'incomplete-store' });
    f.put(PLAN, `${TEXT}Legacy writer acknowledgement\n`);
    f.g('add', PLAN);
    f.g('commit', '-qm', 'old writer');
    f.g('push', '-q', 'origin', 'master');
    assert.equal(planStoreStatus(f.dir).drift.code, 'legacy-authority-drift');
    assert.throws(
      () => updatePlanStoreManifest(f.dir, { ready: true, evidence: { sessions: 'upgraded' } }),
      { code: 'legacy-authority-drift' },
    );
    reconcilePlanStore(f.dir);
    updatePlanStoreManifest(f.dir, { ready: true, evidence: { sessions: 'upgraded' } });
    const current = readPlanSnapshot(f.dir);
    assert.match(current.readPlan('001').text, /Legacy writer acknowledgement/);
    assert.equal(current.manifest.phase2Complete, false);
    updatePlanStoreManifest(f.dir, {
      phase2Complete: true,
      evidence: { handbookCommit: f.source, verified: true },
    });
    assert.equal(readPlanSnapshot(f.dir).manifest.phase2Complete, true);
    assert.throws(() => reconcilePlanStore(f.dir), { code: 'reconcile-ready-store' });
  } finally {
    f.cleanup();
  }
});

test('MAIN view rejects staged and foreign edits, retains unrelated dirt, refreshes moves and rejects older snapshots', () => {
  const f = fixture();
  try {
    imported(f);
    const before = readPlanSnapshot(f.dir);
    refreshPlanView(f.dir, { snapshot: before });
    const moved = 'docs/superpowers/plans/in-progress/001-One.md';
    planStoreWrite(f.dir, {
      message: 'move',
      tool: 'fixture',
      refresh: false,
      mutate: (reader) => ({ [PLAN]: null, [moved]: reader.read(PLAN) }),
    });
    f.put(PLAN, 'Foreign edit\n');
    f.put('unrelated.txt', 'Keep\n');
    assert.throws(() => refreshPlanView(f.dir), { code: 'view-conflict' });
    assert.equal(readFileSync(join(f.dir, PLAN), 'utf8'), 'Foreign edit\n');
    f.put(PLAN, TEXT);
    f.g('add', PLAN); // index equals HEAD, so this is not a staged edit.
    const latest = readPlanSnapshot(f.dir);
    assert.equal(refreshPlanView(f.dir, { snapshot: latest }).ok, true);
    assert.equal(readFileSync(join(f.dir, moved), 'utf8'), TEXT);
    assert.equal(readFileSync(join(f.dir, 'unrelated.txt'), 'utf8'), 'Keep\n');
    assert.throws(() => refreshPlanView(f.dir, { snapshot: before }), {
      code: 'stale-view-snapshot',
    });
    f.put(moved, 'Staged foreign\n');
    f.g('add', moved);
    const warnings = [];
    const published = planStoreWrite(f.dir, {
      message: 'edit',
      tool: 'fixture',
      log: (message) => warnings.push(message),
      mutate: () => ({ [moved]: `${TEXT}New authoritative\n` }),
    });
    assert.equal(published.refresh.ok, false);
    assert.ok(
      warnings.some(
        (message) => message.includes(published.sha) && message.includes('refresh --main'),
      ),
    );
    assert.throws(() => refreshPlanView(f.dir), { code: 'view-conflict' });
    assert.equal(readFileSync(join(f.dir, moved), 'utf8'), 'Staged foreign\n');
    const worktree = join(f.root, 'code');
    f.g('worktree', 'add', '-q', '--detach', worktree, f.source);
    assert.equal(refreshPlanView(worktree, { snapshot: latest }).skipped, 'code-worktree');
  } finally {
    f.cleanup();
  }
});

// plan 5896 S1: the store owns the Status TOKEN (from stage + folder) and keeps the AUTHORED
// tail, so a Status-only edit is pushed and a stale stub token is rewritten; archive writes
// persist the archiving writer's line verbatim; an unchanged write still publishes nothing.
test('phase2 store writes render the Status token from stage and folder, keep the authored tail, and persist the archiving writer Status', () => {
  const stored = TEXT + '\n**Status:** 📋 READY — opened 2026-11-01.\n';
  const f = fixture({ [PLAN]: stored });
  try {
    imported(f);
    updatePlanStoreManifest(f.dir, { phase2Complete: true, evidence: { fixture: true } });
    const write = (message, changes) =>
      planStoreWrite(f.dir, { tool: 'fixture', message, refresh: false, mutate: () => changes });
    const text = () => readPlanSnapshot(f.dir).readPlan('001').text;
    // A Status-only edit (tail) is a real change: the token stays the store's, the tail is new.
    write('status tail', {
      [PLAN]: stored.replace('opened 2026-11-01.', 'rerun landed cd2824ef87d.'),
    });
    assert.equal(text(), TEXT + '\n**Status:** 📋 READY — rerun landed cd2824ef87d.\n');
    // A stale stub token of any case or emoji prefix is rewritten to the folder token.
    for (const authored of ['📋 stub — hand note.', '🟡 Stub — hand note.', 'STUB — hand note.']) {
      write('stale token', { [PLAN]: TEXT + `\n**Status:** ${authored}\n` });
      assert.equal(text(), TEXT + '\n**Status:** 📋 READY — hand note.\n', authored);
    }
    // An unchanged write publishes nothing.
    const before = readPlanSnapshot(f.dir).sha;
    write('noop', { [PLAN]: text() });
    assert.equal(readPlanSnapshot(f.dir).sha, before);
    // A body authored from the rendered view (overlay line, no tail) keeps the stored tail.
    write('from view', { [PLAN]: (TEXT + '\n**Status:** 📋 READY\n').replace('# One', '# One!') });
    assert.equal(
      text(),
      (TEXT + '\n**Status:** 📋 READY — hand note.\n').replace('# One', '# One!'),
    );
    // A move re-derives the token for the destination folder; the authored tail rides along.
    const moved = 'docs/superpowers/plans/in-progress/001-One.md';
    write('active move', { [PLAN]: null, [moved]: TEXT + '\n**Status:** ⏸ PAUSED — claimed.\n' });
    assert.equal(text(), TEXT + '\n**Status:** 🔄 IN PROGRESS — claimed.\n');
    const archived = 'docs/superpowers/plans/archive/001-One.md';
    const completed = TEXT + '\n**Status:** ✅ COMPLETED — archived today.\n';
    write('archive', { [moved]: null, [archived]: completed });
    assert.equal(text(), completed);
  } finally {
    f.cleanup();
  }
});

// plan 5896 review round 1 (62f3df): the writer and stamp-lib's publication verifier render
// the same token only when both pass the configured lanes, so a missing `lanes` is loud.
test('storedRecordText renders with the configured lanes and refuses a call without them', () => {
  const args = {
    previousText: '---\nstage: specced\n---\n# P\n\n**Status:** 📋 READY — note.\n',
    content: '---\nstage: specced\n---\n# P!\n\n**Status:** 📋 READY — note.\n',
    path: 'plans/approved/001-P.md',
    phase2Complete: true,
    plansRoot: 'plans',
    archiveLane: 'archive',
  };
  const lanes = { ready: 'approved', inProgress: 'in-progress', archive: 'archive' };
  assert.equal(
    storedRecordText({ ...args, lanes }),
    '---\nstage: specced\n---\n# P!\n\n**Status:** 📋 READY — note.\n',
  );
  assert.throws(() => storedRecordText(args), /lanes/);
});

test('recorded authority refuses an absent plans ref while status and historical reads remain available', () => {
  for (const authority of [false, true]) {
    const f = fixture({
      'coord.config.json': JSON.stringify({
        handoffDir: 'docs/handoff',
        planStore: authority ? { authority: 'coord/plans' } : {},
      }),
    });
    try {
      imported(f);
      f.g('push', '-q', 'origin', '--delete', PLANS_REF);
      if (authority) {
        assert.throws(() => readPlanSnapshot(f.dir), { code: 'plans-ref-missing' });
        assert.equal(planStoreStatus(f.dir).fault.code, 'plans-ref-missing');
      } else assert.equal(readPlanSnapshot(f.dir).source, 'legacy');
      assert.equal(planStoreStatus(f.dir).source, 'legacy');
      assert.equal(readPlanSnapshot(f.dir, { historicalRef: f.source }).source, 'legacy');
    } finally {
      f.cleanup();
    }
  }
});

test('restore-view previews drift and restores its exact fingerprint in one master commit without touching authority', () => {
  const f = fixture({
    'coord.config.json': JSON.stringify({
      handoffDir: 'docs/handoff',
      planStore: { authority: 'coord/plans' },
    }),
  });
  try {
    imported(f);
    const before = planStoreStatus(f.dir);
    const added = 'docs/superpowers/plans/ready/002-Extra.md';
    f.put(PLAN, 'legacy edit\n');
    f.put(added, '# Extra\n');
    f.g('rm', '-q', BOARD);
    f.g('add', '.');
    f.g('commit', '-qm', 'legacy drift');
    f.g('push', '-q', 'origin', 'master');
    const drifted = f.g('rev-parse', 'HEAD').trim();
    const cli = (...args) =>
      execFileSync(
        process.execPath,
        [
          fileURLToPath(new URL('../plan-store-ref.mjs', import.meta.url)),
          'restore-view',
          '--repo',
          f.dir,
          ...args,
        ],
        { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] },
      );
    const preview = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL('../plan-store-ref.mjs', import.meta.url)),
        'restore-view',
        '--dry',
        '--repo',
        f.dir,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(preview.status, 0, preview.stderr);
    assert.match(preview.stderr, /legacy edit/);
    assert.match(preview.stderr, /002-Extra.md/);
    assert.match(preview.stderr, /board.md/);
    const dry = JSON.parse(preview.stdout);
    assert.deepEqual(dry.changedPaths, planStoreStatus(f.dir).drift.changedPaths);
    assert.equal(f.g('rev-parse', 'origin/master').trim(), drifted);
    const repaired = JSON.parse(cli());
    assert.match(repaired.sha, /^[a-f0-9]{40}$/);
    assert.equal(f.g('rev-list', '--count', `${drifted}..origin/master`).trim(), '1');
    const after = planStoreStatus(f.dir);
    assert.equal(after.drift, null);
    assert.equal(after.manifest.legacyFingerprint.digest, before.manifest.legacyFingerprint.digest);
    assert.equal(after.sha, before.sha);
    assert.equal(f.g('show', `origin/master:${PLAN}`), TEXT);
    assert.equal(f.g('show', `origin/master:${BOARD}`), '# Full board\n\n| Entire | retained |\n');
    assert.equal(f.g('ls-tree', 'origin/master', '--', added), '');
    assert.match(
      f.g('log', '-1', '--format=%B', 'origin/master'),
      /Coord-Write: plan-store-restore-view/,
    );
    assert.throws(
      () => cli(),
      (error) => /nothing-to-restore/.test(error.stderr),
    );
  } finally {
    f.cleanup();
  }
});

test('restore-view batches changed source blobs before restoring their exact bytes', () => {
  const f = fixture({
    'coord.config.json': JSON.stringify({
      handoffDir: 'docs/handoff',
      planStore: { authority: 'coord/plans' },
    }),
  });
  try {
    imported(f);
    const originalBlob = f.g('rev-parse', `${f.source}:${PLAN}`).trim();
    f.put(PLAN, '# Drift\n');
    f.g('add', '.');
    f.g('commit', '-qm', 'drift');
    f.g('push', '-q', 'origin', 'master');
    // Git is the subprocess seam: trace the real CLI rather than replace its reader.
    const result = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL('../plan-store-ref.mjs', import.meta.url)),
        'restore-view',
        '--repo',
        f.dir,
      ],
      { encoding: 'utf8', env: { ...process.env, GIT_TRACE: '1' } },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(
      result.stderr,
      new RegExp(`cat-file blob ${originalBlob}`),
      'source blobs must be prefetched, not read with individual cat-file subprocesses',
    );
    assert.equal(f.g('show', `origin/master:${PLAN}`), TEXT);
  } finally {
    f.cleanup();
  }
});

// Plan 5476 T2: the legacy fingerprint is memoised per legacy tree, never per master commit, and
// a memo hit still compares: a changed legacy file is a new tree, so drift still throws.
test('a warm fingerprint memo survives an unrelated master commit, and a legacy-file change still drifts', () => {
  const f = fixture();
  try {
    imported(f);
    readPlanSnapshot(f.dir); // warms the memo for this legacy tree
    f.put('unrelated.txt', 'A land that never touches the frozen plans\n');
    f.g('add', 'unrelated.txt');
    f.g('commit', '-qm', 'unrelated land');
    f.g('push', '-q', 'origin', 'master');
    const batches = [];
    const counting = (dir, args, opts) => {
      if (args[0] === 'cat-file' && args[1] === '--batch') batches.push(String(opts?.input ?? ''));
      return git(dir, args, opts);
    };
    const snapshot = readPlanSnapshot(f.dir, { _git: counting });
    assert.notEqual(snapshot.policySha, f.source, 'master moved');
    assert.equal(snapshot.readPlan('001').text, TEXT);
    assert.ok(
      !batches.some((input) => input.includes(`:${PLAN}\n`)),
      'a memo hit reads no legacy plan blob',
    );
    f.put(PLAN, `${TEXT}Legacy writer after the memo warmed\n`);
    f.g('add', PLAN);
    f.g('commit', '-qm', 'old writer');
    f.g('push', '-q', 'origin', 'master');
    assert.throws(() => readPlanSnapshot(f.dir), { code: 'legacy-authority-drift' });
  } finally {
    f.cleanup();
  }
});

// Plan 5476 T4: the MAIN view rewrites only files whose bytes differ, and a writer refreshes from
// the store it published (T2), leaving a view a sibling already advanced past it alone.
test('the MAIN view writes only changed files, refreshes from the published store, and keeps a newer view', () => {
  const f = fixture();
  try {
    imported(f);
    const writes = [];
    const writeText = (path, text) => {
      writes.push(path);
      atomicWriteTextSync(path, text);
    };
    refreshPlanView(f.dir, { writeText });
    writes.length = 0;
    const unchanged = refreshPlanView(f.dir, { writeText });
    assert.equal(unchanged.ok, true);
    assert.equal(unchanged.written, 0);
    assert.deepEqual(writes, [], 'an unchanged store writes zero view files');

    const first = planStoreWrite(f.dir, {
      message: 'edit',
      tool: 'fixture',
      writeText,
      mutate: () => ({ [PLAN]: `${TEXT}First authoritative\n` }),
    });
    assert.equal(first.refresh.ok, true);
    assert.equal(first.refresh.sha, first.publishedSha, 'the view shows the published store');
    assert.equal(first.refresh.written, 1);
    assert.deepEqual(writes, [join(f.dir, PLAN)], 'only the edited plan is rewritten');
    assert.equal(readFileSync(join(f.dir, PLAN), 'utf8'), `${TEXT}First authoritative\n`);

    const older = readPlanSnapshot(f.dir);
    planStoreWrite(f.dir, {
      message: 'edit again',
      tool: 'fixture',
      mutate: () => ({ [PLAN]: `${TEXT}Second authoritative\n` }),
    });
    assert.throws(() => refreshPlanView(f.dir, { snapshot: older }), {
      code: 'stale-view-snapshot',
    });
    const kept = refreshPlanView(f.dir, { snapshot: older, allowNewerView: true });
    assert.equal(kept.skipped, 'view-newer');
    assert.equal(readFileSync(join(f.dir, PLAN), 'utf8'), `${TEXT}Second authoritative\n`);
  } finally {
    f.cleanup();
  }
});

// Plan 5476 T2 (cross-process): the legacy digest is cached on disk under the caller's repo root,
// keyed on the legacy tree. Each run below is a FRESH process, so its in-memory memo is empty.
const CACHE = '.scratch/plan-store/legacy-fingerprint-cache.json';
const CHILD = `
const { readPlanSnapshot } = await import(process.env.FP_STORE_URL);
const { git } = await import(process.env.FP_GIT_URL);
const reads = [];
const counting = (dir, args, opts) => {
  if (args[0] === 'cat-file' && args[1] === '--batch') reads.push(String(opts?.input ?? ''));
  return git(dir, args, opts);
};
let result;
try {
  result = { ok: true, text: readPlanSnapshot(process.env.FP_DIR, { _git: counting }).readPlan('001').text };
} catch (error) {
  result = { ok: false, code: error.code };
}
// plan 6083: a prefetch names a blob by its object id, so a legacy plan read is the path-named
// line OR the legacy plan blob's id at the master the read pinned.
const NL = String.fromCharCode(10);
let planOid = null;
try {
  planOid = git(process.env.FP_DIR, ['rev-parse', 'refs/remotes/origin/master:' + process.env.FP_PLAN]).trim();
} catch {}
result.legacyBlobReads = reads.filter(
  (input) =>
    input.includes(':' + process.env.FP_PLAN + NL) ||
    (planOid !== null && input.split(NL).includes(planOid)),
).length;
process.stdout.write(JSON.stringify(result));
`;
function freshProcessRead(f) {
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', CHILD], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PLAN_STORE_TIMINGS: '1',
      FP_STORE_URL: new URL('./plan-store-ref.mjs', import.meta.url).href,
      FP_GIT_URL: new URL('./coord-git.mjs', import.meta.url).href,
      FP_DIR: f.dir,
      FP_PLAN: PLAN,
    },
  });
  assert.equal(run.status, 0, run.stderr);
  const memo = [...run.stderr.matchAll(/^\[timings\] phase=fingerprint .*memo=([a-z-]+)/gm)].map(
    (m) => m[1],
  );
  return { ...JSON.parse(run.stdout), memo };
}

test('a fresh process hits the on-disk legacy digest, a changed legacy tree misses and still drifts', () => {
  const f = fixture();
  try {
    imported(f);
    rmSync(join(f.dir, CACHE), { force: true });
    const cold = freshProcessRead(f);
    assert.equal(cold.ok, true);
    assert.deepEqual(cold.memo, ['miss']);
    assert.ok(cold.legacyBlobReads > 0, 'a miss hashes the legacy plan blobs');
    const warm = freshProcessRead(f);
    assert.equal(warm.ok, true);
    assert.equal(warm.text, TEXT);
    assert.deepEqual(warm.memo, ['disk-hit']);
    assert.equal(warm.legacyBlobReads, 0, 'a disk hit reads no legacy plan blob');

    f.put(PLAN, `${TEXT}Legacy writer after the disk cache warmed\n`);
    f.g('add', PLAN);
    f.g('commit', '-qm', 'old writer');
    f.g('push', '-q', 'origin', 'master');
    const drifted = freshProcessRead(f);
    assert.equal(drifted.ok, false);
    assert.equal(drifted.code, 'legacy-authority-drift');
    assert.equal(drifted.memo[0], 'miss', 'a new legacy tree oid never hits an old entry');
    const cache = JSON.parse(readFileSync(join(f.dir, CACHE), 'utf8'));
    assert.equal(cache.entries.length, 2, 'both trees are cached, newest first, bounded');
  } finally {
    f.cleanup();
  }
});

test('a corrupt on-disk legacy digest cache falls back to a full hash and is rewritten', () => {
  const f = fixture();
  try {
    imported(f);
    mkdirSync(dirname(join(f.dir, CACHE)), { recursive: true });
    writeFileSync(join(f.dir, CACHE), '{ not json');
    const read = freshProcessRead(f);
    assert.equal(read.ok, true);
    assert.equal(read.text, TEXT);
    assert.deepEqual(read.memo, ['miss']);
    const cache = JSON.parse(readFileSync(join(f.dir, CACHE), 'utf8'));
    assert.equal(cache.version, 1);
    assert.equal(cache.entries.length, 1);
    assert.deepEqual(freshProcessRead(f).memo, ['disk-hit']);
  } finally {
    f.cleanup();
  }
});

test('plan 5518: read exposes a resolvable raw baseSha and --raw prints authored bytes', () => {
  const raw = TEXT + '\n**Status:** 📋 STUB — opened today.\n';
  const f = fixture({ [PLAN]: raw });
  try {
    imported(f);
    updatePlanStoreManifest(f.dir, { phase2Complete: true, evidence: { fixture: true } });
    retire(f);
    const cli = (...args) =>
      spawnSync(
        process.execPath,
        [
          fileURLToPath(new URL('../plan-store-ref.mjs', import.meta.url)),
          'read',
          '001',
          '--repo',
          f.dir,
          ...args,
        ],
        { encoding: 'utf8' },
      );
    const read = cli();
    assert.equal(read.status, 0, read.stderr);
    const output = JSON.parse(read.stdout);
    assert.notEqual(output.plan.text, raw);
    assert.equal(f.g('cat-file', '-p', output.baseSha), raw);
    assert.equal(output.sha, planStoreStatus(f.dir).sha);
    assert.equal(output.plan.path, PLAN);
    const bytes = cli('--raw');
    assert.equal(bytes.status, 0, bytes.stderr);
    assert.equal(bytes.stdout, raw);
    assert.equal(bytes.stderr.trim(), `baseSha ${output.baseSha}`);
  } finally {
    f.cleanup();
  }
});

test('plan 6083: a publish on the tip the MAIN view shows refreshes only what it changed', () => {
  const OTHER = 'docs/superpowers/plans/ready/002-Two.md';
  const f = fixture({ [OTHER]: '# Two\n' });
  try {
    imported(f);
    const writes = [];
    const writeText = (path, text) => {
      writes.push(path);
      atomicWriteTextSync(path, text);
    };
    refreshPlanView(f.dir, { writeText });
    writes.length = 0;
    // A move: the old path goes, the new path comes, the untouched plan is never looked at again.
    const MOVED = 'docs/superpowers/plans/waiting-trip/001-One.md';
    const moved = planStoreWrite(f.dir, {
      message: 'move',
      tool: 'fixture',
      writeText,
      mutate: () => ({ [PLAN]: null, [MOVED]: TEXT }),
    });
    assert.equal(moved.refresh.ok, true);
    assert.equal(moved.refresh.incremental, true);
    assert.equal(moved.refresh.sha, moved.publishedSha);
    assert.equal(existsSync(join(f.dir, PLAN)), false, 'the old path is removed');
    assert.equal(readFileSync(join(f.dir, MOVED), 'utf8'), TEXT);
    assert.deepEqual(writes, [join(f.dir, MOVED)]);
    assert.equal(readFileSync(join(f.dir, OTHER), 'utf8'), '# Two\n');
    // The recorded view still names every file, so a later full refresh changes nothing.
    writes.length = 0;
    const full = refreshPlanView(f.dir, { writeText });
    assert.equal(full.incremental, undefined, 'a plain refresh is a full one');
    assert.equal(full.written, 0);
    assert.deepEqual(writes, []);
    // A master commit (a land, a wiki push) changes no lane setting, so the next publish on the
    // view's own tip stays incremental.
    f.put('unrelated.txt', 'master moved' + String.fromCharCode(10));
    f.g('add', 'unrelated.txt');
    f.g('commit', '-qm', 'unrelated master commit');
    f.g('push', '-q', 'origin', 'master');
    writes.length = 0;
    const onMoved = planStoreWrite(f.dir, {
      message: 'edit after a master commit',
      tool: 'fixture',
      writeText,
      mutate: () => ({ [MOVED]: `${TEXT}After master moved` }),
    });
    assert.equal(onMoved.refresh.incremental, true);
    assert.deepEqual(writes, [join(f.dir, MOVED)]);
    // A publish whose base the view never showed (a sibling published without refreshing) falls
    // back to the full scan, and the view still ends up exact.
    planStoreWrite(f.dir, {
      message: 'sibling',
      tool: 'fixture',
      refresh: false,
      mutate: () => ({ [OTHER]: '# Two, edited by a sibling\n' }),
    });
    const after = planStoreWrite(f.dir, {
      message: 'edit',
      tool: 'fixture',
      writeText,
      mutate: () => ({ [MOVED]: `${TEXT}Edited\n` }),
    });
    assert.equal(after.refresh.ok, true);
    assert.equal(after.refresh.incremental, undefined);
    assert.equal(readFileSync(join(f.dir, OTHER), 'utf8'), '# Two, edited by a sibling\n');
    assert.equal(readFileSync(join(f.dir, MOVED), 'utf8'), `${TEXT}Edited\n`);
  } finally {
    f.cleanup();
  }
});

test('plan 6083: a store write rebuilds past its attempt floor until its deadline, then stops', () => {
  const f = fixture();
  try {
    imported(f);
    const staleInfo = () =>
      Object.assign(new Error('push rejected'), {
        stderr: ' ! [rejected]        x -> coord/plans (stale info)\n',
      });
    let pushes = 0;
    let fetches = 0;
    const rejecting = (rejections) => (dir, args, opts) => {
      if (args[0] === 'fetch' && args.some((a) => a.includes('coord/plans'))) fetches += 1;
      if (args[0] === 'push' && args.some((a) => a.includes('refs/heads/coord/plans'))) {
        pushes += 1;
        if (pushes <= rejections) throw staleInfo();
      }
      return git(dir, args, opts);
    };
    const initial = readPlanSnapshot(f.dir);
    fetches = 0;
    let mutates = 0;
    const result = planStoreWrite(f.dir, {
      message: 'contended',
      tool: 'fixture',
      refresh: false,
      initialSnapshot: initial,
      // A floor of 2 attempts stands in for the default 8, so three rejections already pass it.
      attempts: 2,
      _git: rejecting(3),
      mutate: () => {
        mutates += 1;
        return { [PLAN]: `${TEXT}Landed under contention\n` };
      },
    });
    assert.equal(result.ok, true);
    assert.equal(pushes, 4, 'three rejections past the floor of two, then the fourth push lands');
    assert.equal(mutates, 4, 'every attempt rebuilt its change on the tip it read');
    assert.equal(fetches, 3, 'attempt 1 built on the known tip; each retry fetched');
    assert.equal(readPlanSnapshot(f.dir).readPlan('001').text, `${TEXT}Landed under contention\n`);

    // Past the deadline the write stops with a plain message naming the time it tried for.
    pushes = 0;
    let clock = 0;
    assert.throws(
      () =>
        planStoreWrite(f.dir, {
          message: 'never lands',
          tool: 'fixture',
          refresh: false,
          deadlineMs: 1000,
          attempts: 2,
          _now: () => (clock += 150),
          _git: rejecting(Infinity),
          mutate: () => ({ [PLAN]: `${TEXT}Never\n` }),
        }),
      /still rejected after \d+ attempts over \d+ s — origin kept advancing/,
    );
    assert.ok(pushes > 2, 'the deadline kept it going past the floor');
  } finally {
    f.cleanup();
  }
});

// Plan 6577: a killed refresh's view lock or recovery marker recovers itself after 20 minutes.
test('a stale plan view lock or recovery marker recovers itself after 20 minutes, and not before', () => {
  const f = fixture();
  try {
    imported(f);
    const common = join(f.dir, '.git');
    const lock = join(common, 'plan-view.lock');
    const recovery = `${lock}.recovery`;
    const age = (p, ms) => {
      const time = new Date(Date.now() - ms);
      utimesSync(p, time, time);
    };
    const owner = (ownerHost, pid) =>
      writeFileSync(join(lock, 'owner.json'), JSON.stringify({ hostname: ownerHost, pid }));
    const setups = [
      ['recovery marker', () => mkdirSync(recovery), recovery],
      ['ownerless lock', () => mkdirSync(lock), lock],
      [
        'same host, live pid',
        () => {
          mkdirSync(lock);
          owner(osHostname(), process.pid);
        },
        join(lock, 'owner.json'),
      ],
      [
        'other host',
        () => {
          mkdirSync(lock);
          owner('another-box', 4242);
        },
        join(lock, 'owner.json'),
      ],
    ];
    const clear = () => {
      rmSync(recovery, { recursive: true, force: true });
      rmSync(lock, { recursive: true, force: true });
    };
    for (const [name, setup, evidence] of setups) {
      clear();
      setup();
      age(evidence, 60_000);
      assert.throws(() => refreshPlanView(f.dir), { code: 'view-busy' }, name);
      assert.ok(existsSync(evidence), name);
      age(evidence, 21 * 60_000);
      assert.equal(refreshPlanView(f.dir).ok, true, name);
      assert.equal(existsSync(recovery), false, name);
      assert.equal(existsSync(lock), false, name);
    }
    // the existing dead-pid rule still recovers at any age
    clear();
    mkdirSync(lock);
    const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {
      encoding: 'utf8',
    });
    owner(osHostname(), Number(dead.stdout));
    assert.equal(refreshPlanView(f.dir).ok, true);
  } finally {
    f.cleanup();
  }
});
