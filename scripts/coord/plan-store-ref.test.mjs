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
  renameSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir, hostname as osHostname } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';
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
  resolvePlanBase,
  RECORD_INDEX,
} from './plan-store-ref.mjs';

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

const temp = trackedMkdtempSync();
const PLAN = 'docs/superpowers/plans/ready/001-One.md';
const BOARD = 'docs/handoff/board.md';
const TEXT =
  '---\nstage: specced\narchiveNote: historical evidence\n---\n# One\n\nAn  intentionally   spaced line.\n';
function fixture(extra = {}) {
  const root = temp(join(tmpdir(), 'plan-store-'));
  const dir = join(root, 'main');
  const origin = join(root, 'origin.git');
  const call = (...args) =>
    execFileSync('git', args, {
      encoding: 'utf8',
      env: { ...process.env, HUSKY: '0' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  call('init', '--bare', '-q', origin);
  call('init', '-q', '-b', 'master', dir);
  const g = (...args) => call('-C', dir, ...args);
  g('config', 'user.name', 'Fixture');
  g('config', 'user.email', 'fixture@example.invalid');
  g('config', 'core.autocrlf', 'false');
  const put = (p, text) => {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), text);
  };
  for (const [p, text] of Object.entries({
    'coord.config.json': JSON.stringify({
      handoffDir: 'docs/handoff',
      planStore: { plansRoot: 'docs/superpowers/plans' },
    }),
    [PLAN]: TEXT,
    [BOARD]: '# Full board\n\n| Entire | retained |\n',
    'docs/superpowers/plans/batches/support.md': '# Support stays master\n',
    ...extra,
  }))
    put(p, text);
  g('add', '.');
  g('commit', '-qm', 'source');
  g('remote', 'add', 'origin', origin);
  g('push', '-q', '-u', 'origin', 'master');
  return {
    root,
    dir,
    origin,
    g,
    put,
    source: g('rev-parse', 'HEAD').trim(),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}
const imported = (f, opts = {}) =>
  importPlanStore(f.dir, { ready: true, codeLandSha: f.source, ...opts });

function retire(f, paths = [PLAN, BOARD]) {
  f.put('.gitignore', '/docs/superpowers/plans/**\n/docs/handoff/board.md\n');
  f.g('rm', '--cached', '--', ...paths);
  f.g('add', '.gitignore');
  f.g('commit', '-qm', 'retire projections');
  f.g('push', '-q', 'origin', 'master');
}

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

// ---------------------------------------------------------------------------------------------
// Plan 6315: a plan read or write costs the same with 6,000 plans as with 60.
// ---------------------------------------------------------------------------------------------
const ARCHIVE = 'docs/superpowers/plans/archive';
const PLANS_BRANCH = PLANS_REF.replace(/^refs\/heads\//, '');
const recordJson = (rec) => `${JSON.stringify(rec, null, 2)}\n`;
const archivedRecord = (n) => {
  const id = String(9000 + n);
  const path = `${ARCHIVE}/${id}-Old-${n}.md`;
  return {
    key: id,
    id,
    originalPath: path,
    path,
    basename: path.split('/').pop(),
    statusFolder: 'archive',
    text: `# Old ${n}\n\nShipped long ago.\n`,
    metadata: { frontmatterText: null },
  };
};
// Commit straight onto origin's plans ref with git fast-import (one process for thousands of
// records), the way an older writer or a hand repair would: only what `files` names changes.
// `files` maps a path to its new text, or null to delete it; `manifest(m)` edits the manifest.
function rawPlansCommit(f, files, manifest = (m) => m) {
  f.g('fetch', '-q', 'origin', `+refs/heads/${PLANS_BRANCH}:refs/remotes/origin/${PLANS_BRANCH}`);
  const tip = f.g('rev-parse', `refs/remotes/origin/${PLANS_BRANCH}`).trim();
  const m = manifest(JSON.parse(f.g('show', `${tip}:manifest.json`)));
  const all = { ...files, 'manifest.json': `${JSON.stringify(m, null, 2)}\n` };
  const chunks = [
    `commit refs/fixture/plans\ncommitter F <f@example.invalid> 0 +0000\ndata 3\nraw\nfrom ${tip}\n`,
  ];
  for (const [path, text] of Object.entries(all)) {
    if (text === null) chunks.push(`D ${path}\n`);
    else chunks.push(`M 100644 inline ${path}\ndata ${Buffer.byteLength(text)}\n${text}\n`);
  }
  execFileSync('git', ['-C', f.dir, 'fast-import', '--quiet', '--force'], {
    input: chunks.join(''),
    env: { ...process.env, HUSKY: '0' },
  });
  f.g('push', '-q', 'origin', `+refs/fixture/plans:refs/heads/${PLANS_BRANCH}`);
}
function addArchived(f, count) {
  const recs = Array.from({ length: count }, (_, i) => archivedRecord(i));
  rawPlansCommit(
    f,
    Object.fromEntries(recs.map((r) => [`records/${r.key}.json`, recordJson(r)])),
    (m) => ({ ...m, recordKeys: [...m.recordKeys, ...recs.map((r) => r.key)].sort() }),
  );
}
// A _git that counts which record blobs a call reads, by object id or by tree path.
function countingGit(f) {
  const tip = f.g('rev-parse', `refs/remotes/origin/${PLANS_BRANCH}`).trim();
  const oids = new Set(
    f
      .g('ls-tree', '-r', tip, 'records/')
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split(/\s+/)[2]),
  );
  const read = [];
  const _git = (dir, args, opts) => {
    if (args.includes('cat-file')) {
      const wanted = args.includes('--batch')
        ? String(opts?.input ?? '').split('\n')
        : [args.at(-1)];
      for (const w of wanted) if (oids.has(w) || /:records\//.test(w)) read.push(w);
    }
    return git(dir, args, opts);
  };
  return { _git, read };
}
const edit = (f, path, line, opts = {}) =>
  planStoreWrite(f.dir, {
    message: 'stamp',
    tool: 'fixture',
    refresh: false,
    ...opts,
    mutate: (reader) => ({ [path]: `${reader.read(path)}${line}\n` }),
  });
const indexOf = (f) => {
  f.g('fetch', '-q', 'origin', `+refs/heads/${PLANS_BRANCH}:refs/remotes/origin/${PLANS_BRANCH}`);
  const tip = f.g('rev-parse', `refs/remotes/origin/${PLANS_BRANCH}`).trim();
  const listed = Object.fromEntries(
    f
      .g('ls-tree', '-r', tip, 'records/')
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [meta, path] = line.split('\t');
        return [path.slice('records/'.length, -'.json'.length), meta.split(' ')[2]];
      }),
  );
  return { listed, index: JSON.parse(f.g('show', `${tip}:${RECORD_INDEX}`)).records };
};

test('plan 6315: one read and one stamp attempt open the same record blobs with 50 or 5,000 archived plans', () => {
  const counts = [];
  for (const archived of [50, 5000]) {
    const f = fixture();
    try {
      imported(f);
      addArchived(f, archived);
      edit(f, PLAN, 'Warm-up: this write saves the index.');
      const { listed, index } = indexOf(f);
      assert.deepEqual(
        Object.fromEntries(Object.entries(index).map(([k, e]) => [k, e.b])),
        listed,
        'the saved index names every record with its blob id',
      );
      const read = countingGit(f);
      assert.match(resolvePlanBase(f.dir, '001', { _git: read._git }).text, /Warm-up/);
      const write = countingGit(f);
      edit(f, PLAN, 'Counted stamp.', { _git: write._git });
      assert.match(readPlanSnapshot(f.dir).readPlan('001').text, /Counted stamp/);
      counts.push({ archived, read: read.read.length, write: write.read.length });
    } finally {
      f.cleanup();
    }
  }
  assert.equal(counts[0].read, counts[1].read, JSON.stringify(counts));
  assert.equal(counts[0].write, counts[1].write, JSON.stringify(counts));
  assert.ok(counts[1].read <= 2 && counts[1].write <= 2, JSON.stringify(counts));
});

test('plan 6315: a store without an index, or with a stale one, reads correctly and the next write repairs it', () => {
  const f = fixture({ 'docs/superpowers/plans/archive/002-Two.md': '# Two\n' });
  try {
    imported(f);
    edit(f, PLAN, 'Index saved.');
    // An older writer: moves 002, adds 003 and deletes nothing, leaving the index alone.
    const moved = 'docs/superpowers/plans/ready/002-Two.md';
    const old = JSON.parse(f.g('show', `refs/remotes/origin/${PLANS_BRANCH}:records/002.json`));
    const added = { ...archivedRecord(1), key: '003', id: '003' };
    added.path = added.originalPath = `${ARCHIVE}/003-Three.md`;
    added.basename = '003-Three.md';
    rawPlansCommit(
      f,
      {
        'records/002.json': recordJson({
          ...old,
          path: moved,
          statusFolder: 'ready',
          text: '# Two again\n',
        }),
        'records/003.json': recordJson(added),
      },
      (m) => ({ ...m, recordKeys: [...m.recordKeys, '003'].sort() }),
    );
    let snap = readPlanSnapshot(f.dir);
    assert.equal(snap.readPlan('002').path, moved);
    assert.equal(snap.readPlan('002').statusFolder, 'ready');
    assert.equal(snap.io.read(moved), '# Two again\n');
    assert.equal(snap.readPlan('003').path, added.path);
    assert.deepEqual(
      snap.listPlans({ status: 'archive', includeText: false }).map((r) => r.key),
      ['003'],
    );
    // No index at all: every entry is rebuilt from the records.
    rawPlansCommit(f, { [RECORD_INDEX]: null });
    snap = readPlanSnapshot(f.dir);
    assert.equal(snap.readPlan('002').path, moved);
    assert.equal(snap.readPlan('001').text.endsWith('Index saved.\n'), true);
    // The next write by this code saves an index that matches every record again.
    edit(f, PLAN, 'Repaired.');
    const { listed, index } = indexOf(f);
    assert.deepEqual(Object.fromEntries(Object.entries(index).map(([k, e]) => [k, e.b])), listed);
    assert.equal(index['002'].p, moved);
  } finally {
    f.cleanup();
  }
});

test('plan 6315: every whole-store rule still refuses its bad store, with the index present', () => {
  const f = fixture({ 'docs/superpowers/plans/archive/002-Two.md': '# Two\n' });
  try {
    imported(f);
    edit(f, PLAN, 'Index saved.');
    const tip = () => f.g('rev-parse', `refs/remotes/origin/${PLANS_BRANCH}`).trim();
    const good = tip();
    const restore = () => f.g('push', '-q', '-f', 'origin', `${good}:refs/heads/${PLANS_BRANCH}`);
    const refuses = (message, files, manifest) => {
      rawPlansCommit(f, files, manifest);
      assert.throws(
        () => readPlanSnapshot(f.dir),
        { code: 'malformed-store', message },
        message.source,
      );
      restore();
    };
    const rec002 = JSON.parse(f.g('show', `${good}:records/002.json`));
    refuses(/duplicate manifest record keys/, {}, (m) => ({
      ...m,
      recordKeys: [...m.recordKeys, '001'],
    }));
    refuses(/manifest record missing: records\/004\.json/, {}, (m) => ({
      ...m,
      recordKeys: [...m.recordKeys, '004'].sort(),
    }));
    refuses(/record inventory differs from manifest/, {
      'records/005.json': recordJson({ ...rec002, key: '005' }),
    });
    refuses(/duplicate virtual plan paths/, {
      'records/002.json': recordJson({ ...rec002, path: PLAN }),
    });
    refuses(/record path invalid/, {
      'records/002.json': recordJson({ ...rec002, path: 'elsewhere/002-Two.md' }),
    });
    refuses(/unsafe record key/, {}, (m) => ({ ...m, recordKeys: [...m.recordKeys, '../x'] }));
    // The per-record rules run on every record whose index entry is rebuilt, and on any write.
    rawPlansCommit(f, { 'records/002.json': recordJson({ ...rec002, key: '999' }) });
    assert.throws(() => readPlanSnapshot(f.dir), {
      code: 'malformed-store',
      message: /record invalid/,
    });
    assert.throws(() => edit(f, PLAN, 'touch'), {
      code: 'malformed-store',
      message: /record invalid/,
    });
    restore();
    // An index that names the right blob but the wrong path is caught when the record opens.
    const index = JSON.parse(f.g('show', `${good}:${RECORD_INDEX}`));
    index.records['002'].p = `${ARCHIVE}/002-Renamed.md`;
    rawPlansCommit(f, { [RECORD_INDEX]: `${JSON.stringify(index)}\n` });
    assert.throws(() => readPlanSnapshot(f.dir).readPlan('002').text, {
      code: 'malformed-store',
      message: /record index differs from record/,
    });
    restore();
    // An index that names the right blob but a folder its path does not give is rebuilt.
    index.records['002'] = { ...index.records['002'], p: rec002.path, s: 'ready' };
    rawPlansCommit(f, { [RECORD_INDEX]: `${JSON.stringify(index)}\n` });
    const moved = readPlanSnapshot(f.dir);
    assert.deepEqual(
      moved.listPlans({ status: 'ready', includeText: false }).map((r) => r.key),
      ['001'],
    );
    assert.equal(moved.readPlan('002').statusFolder, 'archive');
    restore();
    assert.equal(readPlanSnapshot(f.dir).readPlan('002').text, '# Two\n');
  } finally {
    f.cleanup();
  }
});

test('plan 6315: a listed record opens on first read and edits stay on the copy', () => {
  const f = fixture({ 'docs/superpowers/plans/archive/002-Two.md': '# Two\n' });
  try {
    imported(f);
    edit(f, PLAN, 'Index saved.');
    const counter = countingGit(f);
    const snap = readPlanSnapshot(f.dir, { _git: counter._git });
    const listed = snap.listPlans({ includeText: false });
    assert.deepEqual(
      listed.map((r) => [r.key, r.statusFolder]),
      [
        ['001', 'ready'],
        ['002', 'archive'],
      ],
    );
    assert.equal(counter.read.length, 0, 'paths, folders and ids need no record body');
    assert.equal('text' in listed[1], false);
    assert.equal(listed[1].metadata.frontmatterText, null);
    assert.equal(counter.read.length, 1, 'reading one archived field opened that record only');
    const copy = snap.listPlans()[1];
    copy.text = 'changed';
    assert.equal(snap.readPlan('002').text, '# Two\n');
    assert.deepEqual(JSON.parse(JSON.stringify(snap.readPlan('002'))), {
      ...JSON.parse(f.g('show', `refs/remotes/origin/${PLANS_BRANCH}:records/002.json`)),
    });
    assert.deepEqual({ ...copy, text: '# Two\n' }, { ...snap.readPlan('002') });
  } finally {
    f.cleanup();
  }
});

// The loader as it was on the spec-pass commit, run from history: it must read and write a store
// that carries the index, and this loader must read what it wrote afterwards.
const OLD_LOADER_SHA = '4d2dd9d7b9a9082e15fc1961911512c582021596';
const HERE = dirname(fileURLToPath(import.meta.url));
// This clone's top level, or null when the spec-pass commit is not in it (a shallow clone).
function oldLoaderClone() {
  const has = spawnSync('git', ['-C', HERE, 'cat-file', '-e', `${OLD_LOADER_SHA}^{commit}`]);
  if (has.status !== 0) return null;
  return execFileSync('git', ['-C', HERE, 'rev-parse', '--show-toplevel'], {
    encoding: 'utf8',
  }).trim();
}
// The scripts tree as it was on the spec-pass commit, unpacked ONCE per test file; returns its
// module.
let oldRoot = null;
async function importOldModule(top, module) {
  oldRoot ??= temp(join(tmpdir(), 'plan-store-old-'));
  const root = oldRoot;
  mkdirSync(root, { recursive: true });
  if (!existsSync(join(root, 'scripts'))) {
    const tar = execFileSync(
      'git',
      [
        '-C',
        top,
        'archive',
        '--format=tar',
        OLD_LOADER_SHA,
        '--',
        'scripts',
        ':(exclude,glob)**/*.test.mjs',
        ':(exclude,glob)scripts/**/fixtures/**',
      ],
      { maxBuffer: 256 * 1024 * 1024 },
    );
    execFileSync('tar', ['-x', '-f', '-', '-C', root], { input: tar });
  }
  return import(pathToFileURL(join(root, 'scripts', 'coord', module)).href);
}
test('plan 6315: the loader on the spec-pass commit reads and writes a store carrying the index', async (t) => {
  const top = oldLoaderClone();
  if (!top) {
    t.skip(`commit ${OLD_LOADER_SHA.slice(0, 11)} is not in this clone`);
    return;
  }
  const f = fixture({ 'docs/superpowers/plans/archive/002-Two.md': '# Two\n' });
  try {
    imported(f);
    edit(f, PLAN, 'Index saved.');
    const oldStore = await importOldModule(top, 'plan-store-ref.mjs');
    const before = oldStore.readPlanSnapshot(f.dir);
    assert.match(before.readPlan('001').text, /Index saved\./);
    assert.equal(before.readPlan('002').text, '# Two\n');
    oldStore.planStoreWrite(f.dir, {
      message: 'old writer',
      tool: 'fixture',
      refresh: false,
      mutate: (reader) => ({
        [PLAN]: `${reader.read(PLAN)}Old writer.\n`,
        'docs/superpowers/plans/archive/002-Two.md': null,
        'docs/superpowers/plans/ready/002-Two.md': '# Two, back\n',
      }),
    });
    const after = readPlanSnapshot(f.dir);
    assert.match(after.readPlan('001').text, /Old writer\.\n$/);
    assert.equal(after.readPlan('002').path, 'docs/superpowers/plans/ready/002-Two.md');
    assert.equal(after.readPlan('002').text, '# Two, back\n');
    const { index } = indexOf(f);
    assert.equal(index['002'].p, 'docs/superpowers/plans/archive/002-Two.md', 'left stale');
    edit(f, PLAN, 'New writer.');
    assert.equal(indexOf(f).index['002'].p, 'docs/superpowers/plans/ready/002-Two.md');
    assert.match(oldStore.readPlanSnapshot(f.dir).readPlan('001').text, /New writer\.\n$/);
  } finally {
    f.cleanup();
  }
});

// The binding check on the live board: over this clone's own plans ref, the loader as it was on
// the spec-pass commit and this loader give the same record for every plan, and the current
// board code gives the same board, the same rendered in-progress plans and the same blocker
// verdicts over either. Only the loader changed, so any difference is the loader's.
test("plan 6315: on this clone's plans ref the old and new loader give the same records and board verdicts", async (t) => {
  const top = oldLoaderClone();
  const ref = `refs/remotes/origin/${PLANS_BRANCH}`;
  const tip =
    top && spawnSync('git', ['-C', top, 'rev-parse', '--verify', '-q', ref], { encoding: 'utf8' });
  if (!top || tip.status !== 0) {
    t.skip('this clone has no plans ref or no spec-pass commit');
    return;
  }
  const opts = {
    plansSha: tip.stdout.trim(),
    policyRef: OLD_LOADER_SHA,
    fetch: false,
  };
  const oldStore = await importOldModule(top, 'plan-store-ref.mjs');
  const snaps = { old: oldStore.readPlanSnapshot(top, opts), new: readPlanSnapshot(top, opts) };
  const records = Object.fromEntries(
    Object.entries(snaps).map(([k, s]) => [
      k,
      new Map(s.listPlans().map((r) => [r.key, JSON.stringify(r)])),
    ]),
  );
  const differ = [...new Set([...records.old.keys(), ...records.new.keys()])].filter(
    (key) => records.old.get(key) !== records.new.get(key),
  );
  assert.deepEqual(differ, [], 'records that differ between the old and new loader');
  const { readBoardView } = await import('./board-view.mjs');
  const { loadCorpusView } = await import('./board-write-gate.mjs');
  const sources = { claims: new Map(), queue: { parsed: { entries: [] } } };
  const verdicts = (snap) => {
    const view = readBoardView(top, { snapshot: snap, ...sources });
    const corpus = loadCorpusView(snap.io, []);
    const lanes = snap.io.config().lanes;
    const plans = snap.listPlans({ includeText: false });
    return {
      board: view.content,
      inProgress: plans
        .filter((r) => r.statusFolder === lanes.inProgress)
        .map((r) => [r.key, view.renderPlan(snap.readPlan(r.key))]),
      status: plans.map((r) => [r.id, corpus.statusOf(r.id)]),
      shipped: plans
        .filter((r) => r.statusFolder === lanes.archive && r.id)
        .map((r) => [r.id, corpus.isShipped(r.id)]),
    };
  };
  const before = verdicts(snaps.old);
  const after = verdicts(snaps.new);
  for (const kind of Object.keys(before)) assert.deepEqual(after[kind], before[kind], kind);
});

test('plan 6315: five writers each landing three one-plan writes all get in within three attempts', async () => {
  const plans = Array.from({ length: 5 }, (_, i) => `docs/superpowers/plans/ready/10${i}-W${i}.md`);
  const f = fixture(Object.fromEntries(plans.map((p, i) => [p, `# Writer ${i}\n`])));
  try {
    imported(f);
    addArchived(f, 300);
    edit(f, PLAN, 'Index saved.');
    const moduleUrl = new URL('./plan-store-ref.mjs', import.meta.url).href;
    const script = `
      const { planStoreWrite } = await import(${JSON.stringify(moduleUrl)});
      const [dir, path] = process.argv.slice(1);
      const attempts = [];
      for (let n = 1; n <= 3; n++) {
        const r = planStoreWrite(dir, {
          message: 'writer ' + n, tool: 'fixture', refresh: false,
          mutate: (reader) => ({ [path]: reader.read(path) + 'write ' + n + '\\n' }),
        });
        attempts.push(r.attempts);
      }
      process.stdout.write(JSON.stringify(attempts));`;
    const { spawn } = await import('node:child_process');
    const run = (path) =>
      new Promise((resolveRun, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', script, f.dir, path], {
          env: { ...process.env, HUSKY: '0' },
        });
        let out = '';
        let err = '';
        child.stdout.on('data', (d) => (out += d));
        child.stderr.on('data', (d) => (err += d));
        child.on('error', reject);
        child.on('close', (code) =>
          code === 0 ? resolveRun(JSON.parse(out)) : reject(new Error(`${path}: ${err}`)),
        );
      });
    const attempts = await Promise.all(plans.map(run));
    const snap = readPlanSnapshot(f.dir);
    for (const p of plans) assert.match(snap.io.read(p), /write 1\nwrite 2\nwrite 3\n$/);
    assert.ok(Math.max(...attempts.flat()) <= 3, JSON.stringify(attempts));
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

// plan 6903: in the generated view, a ready/ or in-progress/ plan naming an epic sits in a folder
// named after the epic; the plan store keeps its flat paths and every move re-derives the folders.
const PLANS_DIR = 'docs/superpowers/plans';
const epicText = (epic, title = 'T') =>
  `---\n${epic === undefined ? '' : `epic: ${epic}\n`}stage: specced\n---\n# ${title}\n`;
const storePath = (lane, name) => `${PLANS_DIR}/${lane}/${name}`;
const onDisk = (f, p) => join(f.dir, p);
function addPlans(f, specs) {
  planStoreWrite(f.dir, {
    message: 'add',
    tool: 'fixture',
    refresh: false,
    mutate: () => Object.fromEntries(specs),
  });
}
function setEpic(f, path, epic, opts = {}) {
  return planStoreWrite(f.dir, {
    message: 'epic',
    tool: 'fixture',
    refresh: false,
    ...opts,
    mutate: (reader) => ({
      [path]: reader
        .read(path)
        .replace(/^epic: .*\n/m, '')
        .replace(/^---\n/, `---\n${epic === undefined ? '' : `epic: ${epic}\n`}`),
    }),
  });
}
const P = (n, name) => `${n}-${name}.md`;
function epicFixture() {
  const f = fixture();
  imported(f);
  addPlans(f, [
    [storePath('ready', P(101, 'One')), epicText('alpha')],
    [storePath('in-progress', P(102, 'Two')), epicText('alpha')],
    [storePath('ready', P(103, 'Three')), epicText('none')],
    [storePath('ready', P(104, 'Four')), epicText(undefined)],
    [storePath('ready', P(105, 'Five')), epicText("'Not A Slug'")],
    [storePath('waiting-blocked', P(106, 'Six')), epicText('alpha')],
    [storePath('parked/country-x', P(107, 'Seven')), epicText('beta')],
  ]);
  return f;
}

test('plan 6903: a ready or in-progress plan naming an epic is viewed under the epic folder, the store stays flat', () => {
  const f = epicFixture();
  try {
    const tipBefore = f.g('ls-remote', 'origin', PLANS_REF).trim();
    refreshPlanView(f.dir);
    const at = (lane, name, epic) =>
      existsSync(onDisk(f, `${PLANS_DIR}/${lane}/${epic ? `${epic}/` : ''}${name}`));
    assert.ok(at('ready', P(101, 'One'), 'alpha') && !at('ready', P(101, 'One')));
    assert.ok(at('in-progress', P(102, 'Two'), 'alpha') && !at('in-progress', P(102, 'Two')));
    assert.ok(at('ready', P(103, 'Three')) && at('ready', P(104, 'Four')));
    assert.ok(at('ready', P(105, 'Five')));
    assert.ok(
      at('waiting-blocked', P(106, 'Six')) && !at('waiting-blocked', P(106, 'Six'), 'alpha'),
    );
    assert.ok(existsSync(onDisk(f, `${PLANS_DIR}/parked/country-x/${P(107, 'Seven')}`)));
    const writes = [];
    const second = refreshPlanView(f.dir, {
      writeText: (p, t) => (writes.push(p), atomicWriteTextSync(p, t)),
    });
    assert.equal(second.written, 0);
    assert.deepEqual(writes, []);
    assert.equal(f.g('ls-remote', 'origin', PLANS_REF).trim(), tipBefore);
  } finally {
    f.cleanup();
  }
});

for (const mode of ['incremental', 'full']) {
  test(`plan 6903: an epic change, a lane move and a lost epic move the viewed file and drop emptied folders (${mode})`, () => {
    const f = epicFixture();
    try {
      refreshPlanView(f.dir);
      const name = P(101, 'One');
      const flat = (lane) => storePath(lane, name);
      const opts = mode === 'full' ? { refresh: false } : {};
      const step = (mutate) => {
        const r = planStoreWrite(f.dir, { message: 'step', tool: 'fixture', ...opts, mutate });
        if (mode === 'full') refreshPlanView(f.dir);
        else assert.equal(r.refresh.incremental, true);
      };
      const dir = (lane, epic) => existsSync(onDisk(f, `${PLANS_DIR}/${lane}/${epic}`));
      const here = (lane, epic) =>
        existsSync(onDisk(f, epic ? `${PLANS_DIR}/${lane}/${epic}/${name}` : flat(lane)));
      step((r) => ({
        [flat('ready')]: r.read(flat('ready')).replace('epic: alpha', 'epic: beta'),
      }));
      assert.ok(here('ready', 'beta') && !here('ready', 'alpha') && !here('ready'));
      assert.equal(dir('ready', 'alpha'), false, 'the emptied alpha folder is gone');
      step((r) => ({ [flat('ready')]: null, [flat('in-progress')]: r.read(flat('ready')) }));
      assert.ok(here('in-progress', 'beta') && !here('ready', 'beta') && !here('ready'));
      assert.equal(dir('ready', 'beta'), false);
      step((r) => ({
        [flat('in-progress')]: r.read(flat('in-progress')).replace('epic: beta', 'epic: none'),
      }));
      assert.ok(here('in-progress') && !here('in-progress', 'beta'));
      assert.equal(dir('in-progress', 'beta'), false);
      step((r) => ({
        [flat('in-progress')]: null,
        [flat('waiting-blocked')]: r.read(flat('in-progress')),
      }));
      assert.ok(here('waiting-blocked') && !here('in-progress'));
    } finally {
      f.cleanup();
    }
  });
}

for (const mode of ['full', 'incremental']) {
  test(`plan 6903: a flat view from before the change moves under its epic on the next refresh (${mode})`, () => {
    const f = fixture();
    try {
      imported(f);
      const a = storePath('ready', P(101, 'One')),
        b = storePath('in-progress', P(102, 'Two')),
        o = storePath('ready', P(110, 'Other'));
      addPlans(f, [
        [a, epicText('alpha')],
        [b, epicText('alpha')],
        [o, epicText(undefined)],
      ]);
      refreshPlanView(f.dir);
      // Put the view back as the code before this plan left it: flat files, flat provenance.
      const provenance = join(f.dir, '.git', 'plan-view.json');
      const record = JSON.parse(readFileSync(provenance, 'utf8'));
      for (const p of [a, b]) {
        const grouped = p.replace(/\/([^/]+)$/, '/alpha/$1');
        renameSync(onDisk(f, grouped), onDisk(f, p));
        record.paths[p] = record.paths[grouped];
        delete record.paths[grouped];
      }
      writeFileSync(provenance, JSON.stringify(record));
      if (mode === 'full') refreshPlanView(f.dir);
      else {
        const r = planStoreWrite(f.dir, {
          message: 'unrelated',
          tool: 'fixture',
          mutate: (rd) => ({ [o]: `${rd.read(o)}x\n` }),
        });
        assert.equal(r.refresh.incremental, true);
      }
      assert.ok(existsSync(onDisk(f, `${PLANS_DIR}/ready/alpha/${P(101, 'One')}`)));
      assert.ok(existsSync(onDisk(f, `${PLANS_DIR}/in-progress/alpha/${P(102, 'Two')}`)));
      assert.ok(!existsSync(onDisk(f, a)) && !existsSync(onDisk(f, b)), 'no flat copy is left');
    } finally {
      f.cleanup();
    }
  });
}

for (const kind of ['local', 'staged']) {
  test(`plan 6903: a ${kind} edit of an epic-folder file stops a refresh that would move it`, () => {
    const f = epicFixture();
    try {
      refreshPlanView(f.dir);
      const name = P(101, 'One');
      const viewed = onDisk(f, `${PLANS_DIR}/ready/alpha/${name}`);
      const other = onDisk(f, `${PLANS_DIR}/ready/${P(103, 'Three')}`);
      const otherBefore = readFileSync(other, 'utf8');
      writeFileSync(viewed, 'Local edit\n');
      if (kind === 'staged') f.g('add', '-f', viewed);
      setEpic(f, storePath('ready', name), 'beta');
      assert.throws(
        () => refreshPlanView(f.dir),
        (e) => e.code === 'view-conflict' && e.message.includes(`ready/alpha/${name}`),
      );
      assert.equal(readFileSync(viewed, 'utf8'), 'Local edit\n');
      assert.ok(!existsSync(onDisk(f, `${PLANS_DIR}/ready/beta/${name}`)));
      assert.equal(readFileSync(other, 'utf8'), otherBefore);
    } finally {
      f.cleanup();
    }
  });
}

test('plan 6903: an incremental refresh after an epic change reads no archived record and writes one file', () => {
  const reads = [];
  for (const archived of [50, 300]) {
    const f = epicFixture();
    try {
      addArchived(f, archived);
      edit(f, storePath('ready', P(103, 'Three')), 'Warm-up: this write saves the index.');
      refreshPlanView(f.dir);
      const name = P(101, 'One');
      const counted = countingGit(f);
      const writes = [];
      const r = setEpic(f, storePath('ready', name), 'beta', {
        refresh: true,
        _git: counted._git,
        writeText: (p, t) => (writes.push(p), atomicWriteTextSync(p, t)),
      });
      assert.equal(r.refresh.incremental, true);
      assert.deepEqual(writes, [onDisk(f, `${PLANS_DIR}/ready/beta/${name}`)]);
      assert.ok(!existsSync(onDisk(f, `${PLANS_DIR}/ready/alpha/${name}`)));
      reads.push(counted.read.length);
    } finally {
      f.cleanup();
    }
  }
  assert.equal(reads[0], reads[1], `reads by archive size: ${reads}`);
});

test('plan 6903: a file the view did not write keeps its epic folder', () => {
  const f = epicFixture();
  try {
    refreshPlanView(f.dir);
    const name = P(101, 'One');
    const note = onDisk(f, `${PLANS_DIR}/ready/alpha/notes.txt`);
    writeFileSync(note, 'mine\n');
    setEpic(f, storePath('ready', name), 'none');
    refreshPlanView(f.dir);
    assert.ok(existsSync(note), 'the foreign file and its folder stay');
    assert.ok(existsSync(onDisk(f, storePath('ready', name))));
  } finally {
    f.cleanup();
  }
});

const NUMBERED_LANES = {
  inProgress: '2.in-progress',
  pendingApproval: '3.pending-approval',
  ready: '4.ready',
  waitingGrill: '5.waiting-grill',
  waitingOperator: '6.waiting-operator',
  waitingBlocked: '7.waiting-blocked',
  waitingDate: '8.waiting-date',
  waitingTrip: '9.waiting-trip',
  archive: '10.archive',
  parked: '11.parked',
};
function setViewFolders(f, viewFolders, extra = []) {
  const path = 'coord.config.json';
  const config = JSON.parse(readFileSync(onDisk(f, path), 'utf8'));
  f.put(path, JSON.stringify({ ...config, planStore: { ...config.planStore, viewFolders } }));
  f.g('add', path, ...extra);
  f.g('commit', '-qm', 'configure the view folders');
  f.g('push', '-q', 'origin', 'master');
}

test('plan 7000: numbered refresh preserves store paths and groups epic tasks', () => {
  const f = epicFixture();
  try {
    const planInEachLane = Object.values(NUMBERED_LANES).map((folder, i) => [
      storePath(folder.split('.')[1], P(200 + i, 'Lane')),
      epicText(undefined),
    ]);
    addPlans(f, planInEachLane);
    setViewFolders(f, NUMBERED_LANES);
    const before = f.g('ls-remote', 'origin', PLANS_REF);
    refreshPlanView(f.dir);
    for (const [path] of planInEachLane) {
      const folder = Object.values(NUMBERED_LANES).find((name) =>
        path.includes('/' + name.split('.')[1] + '/'),
      );
      assert.ok(
        existsSync(onDisk(f, path.replace(folder.split('.')[1] + '/', folder + '/'))),
        folder,
      );
      assert.equal(existsSync(onDisk(f, path)), false, path);
    }
    for (const path of [
      '2.in-progress/alpha/102-Two.md',
      '4.ready/alpha/101-One.md',
      '11.parked/country-x/107-Seven.md',
    ])
      assert.ok(existsSync(onDisk(f, `${PLANS_DIR}/${path}`)), path);
    assert.equal(refreshPlanView(f.dir).written, 0);
    assert.equal(f.g('ls-remote', 'origin', PLANS_REF), before);
    const path = storePath('ready', '101-One.md');
    assert.ok(
      readPlanSnapshot(f.dir)
        .listPlans({ status: 'ready' })
        .some((record) => record.path === path),
    );
    const cli = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL('../plan-store-ref.mjs', import.meta.url)),
        'read',
        '101',
        '--repo',
        f.dir,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(JSON.parse(cli.stdout).plan.path, path);
  } finally {
    f.cleanup();
  }
});

test('plan 7000: adding view folders forces a full migration and prunes emptied old folders', () => {
  const f = epicFixture();
  try {
    const { sha } = refreshPlanView(f.dir);
    f.put(storePath('ready', 'notes.txt'), 'keep me');
    setViewFolders(f, NUMBERED_LANES);
    const migrated = refreshPlanView(f.dir, { baseSha: sha, changedPaths: [] });
    assert.equal(migrated.incremental, undefined);
    for (const lane of ['in-progress', 'parked', 'waiting-blocked', 'ready/alpha'])
      assert.equal(existsSync(onDisk(f, `${PLANS_DIR}/${lane}`)), false, lane);
    assert.equal(existsSync(onDisk(f, storePath('ready', '103-Three.md'))), false);
    assert.equal(readFileSync(onDisk(f, storePath('ready', 'notes.txt')), 'utf8'), 'keep me');
    assert.ok(existsSync(onDisk(f, storePath('4.ready/alpha', '101-One.md'))));
  } finally {
    f.cleanup();
  }
});

// Pin the numbered-folder migration the land relies on.
test('plan 7366: renumbering a browsed folder moves its plans and removes the emptied old folder', () => {
  const f = epicFixture();
  try {
    setViewFolders(f, { ...NUMBERED_LANES, inProgress: '1.in-progress' });
    const { sha } = refreshPlanView(f.dir);
    assert.ok(existsSync(onDisk(f, storePath('1.in-progress/alpha', '102-Two.md'))));

    setViewFolders(f, NUMBERED_LANES);
    const migrated = refreshPlanView(f.dir, { baseSha: sha, changedPaths: [] });
    assert.equal(migrated.incremental, undefined);
    assert.ok(existsSync(onDisk(f, storePath('2.in-progress/alpha', '102-Two.md'))));
    assert.equal(existsSync(onDisk(f, `${PLANS_DIR}/1.in-progress`)), false);
    assert.equal(refreshPlanView(f.dir).written, 0);
  } finally {
    f.cleanup();
  }
});

for (const staged of [false, true]) {
  test(`plan 7000: migration preserves ${staged ? 'staged' : 'local'} edits without writing`, () => {
    const f = epicFixture();
    try {
      refreshPlanView(f.dir);
      setViewFolders(f, NUMBERED_LANES);
      const path = storePath('ready', '103-Three.md');
      const before = readFileSync(onDisk(f, path), 'utf8');
      if (staged) f.g('add', '-f', path);
      else f.put(path, 'local edit');
      assert.throws(
        () => refreshPlanView(f.dir),
        (err) => err.code === 'view-conflict' && err.conflicts.includes(path),
      );
      assert.equal(readFileSync(onDisk(f, path), 'utf8'), staged ? before : 'local edit');
      assert.equal(existsSync(onDisk(f, `${PLANS_DIR}/4.ready`)), false);
      if (staged) f.g('reset', '--', path);
      else f.put(path, before);
      refreshPlanView(f.dir);
      assert.ok(existsSync(onDisk(f, storePath('4.ready', '103-Three.md'))));
    } finally {
      f.cleanup();
    }
  });
}

test('plan 7000: numbered incremental moves remove old copies and keep current lane roots', () => {
  const f = fixture();
  try {
    imported(f);
    setViewFolders(f, NUMBERED_LANES);
    const blocked = storePath('waiting-blocked', '106-Six.md');
    const ready = storePath('ready', '101-One.md');
    addPlans(f, [
      [blocked, epicText(undefined)],
      [ready, epicText('alpha')],
    ]);
    refreshPlanView(f.dir);
    for (const [from, to, prior, next] of [
      [
        blocked,
        storePath('pending-approval', '106-Six.md'),
        '7.waiting-blocked/106-Six.md',
        '3.pending-approval/106-Six.md',
      ],
      [
        ready,
        storePath('archive', '101-One.md'),
        '4.ready/alpha/101-One.md',
        '10.archive/101-One.md',
      ],
      [PLAN, storePath('archive', '001-One.md'), '4.ready/001-One.md', '10.archive/001-One.md'],
    ]) {
      const result = planStoreWrite(f.dir, {
        message: 'move',
        tool: 'fixture',
        mutate: (reader) => ({ [from]: null, [to]: reader.read(from) }),
      });
      assert.equal(result.refresh.incremental, true);
      assert.equal(existsSync(onDisk(f, `${PLANS_DIR}/${prior}`)), false);
      assert.ok(existsSync(onDisk(f, `${PLANS_DIR}/${next}`)), next);
    }
    assert.equal(existsSync(onDisk(f, `${PLANS_DIR}/4.ready/alpha`)), false);
    assert.ok(existsSync(onDisk(f, `${PLANS_DIR}/4.ready`)));
  } finally {
    f.cleanup();
  }
});

for (const [key, value, other] of [
  ['bogus', '4.ready'],
  ['ready', 'a/b'],
  ['ready', '..'],
  ['ready', 'ready.'],
  ['ready', '4.ready', { inProgress: '4.ready' }],
  ['ready', 'waiting-blocked'],
  ['ready', '1.epics'],
  // Pin the tracked-folder refusal the land relies on.
  ['inProgress', '1.epics'],
  ['ready', 'FOG.md'],
]) {
  test(`plan 7000: view-config refuses ${key}=${value}${other ? ' (duplicate)' : ''}`, () => {
    const f = fixture({
      [`${PLANS_DIR}/1.epics/alpha.md`]: '# Epic\n',
      [`${PLANS_DIR}/FOG.md`]: '# Fog\n',
    });
    try {
      imported(f);
      setViewFolders(f, { [key]: value, ...other });
      assert.throws(
        () => refreshPlanView(f.dir),
        (err) => err.code === 'view-config' && err.message.includes(key),
      );
      assert.equal(existsSync(onDisk(f, '.git/plan-view.json')), false);
    } finally {
      f.cleanup();
    }
  });
}

test('plan 7000: numbered projection is fenced on publish and named by the drift check', () => {
  const f = fixture();
  const path = storePath('4.ready', '9999-Coord-x.md');
  try {
    imported(f);
    setViewFolders(f, NUMBERED_LANES);
    const config = JSON.parse(readFileSync(onDisk(f, 'coord.config.json'), 'utf8'));
    f.put(
      'coord.config.json',
      JSON.stringify({
        ...config,
        planStore: { ...config.planStore, authority: 'coord/plans' },
      }),
    );
    f.g('commit', '-qam', 'configure plans authority');
    f.g('push', '-q', 'origin', 'master');
    const fence = frozenProjectionFilter({
      exists: () => false,
      read: (p) => (p === 'coord.config.json' ? readFileSync(onDisk(f, p), 'utf8') : null),
    });
    assert.equal(fence(path), true);
    assert.equal(fence(storePath('1.epics', 'alpha.md')), false);
    f.put(path, '# Stray projection\n');
    f.g('add', '-f', path);
    f.g('commit', '-qm', 'track a numbered projection');
    f.g('push', '-q', 'origin', 'master');
    assert.throws(
      () => readPlanSnapshot(f.dir),
      (err) => err.code === 'legacy-authority-drift' && err.changedPaths.includes(path),
    );
  } finally {
    f.cleanup();
  }
});
