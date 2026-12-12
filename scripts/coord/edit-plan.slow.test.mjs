// New test file justification: isolate slow fixture-repo cases so the existing name-paired file stays within its push budget.
// Plan 5687: these cases are deliberately not push-paired (cost); they run in the daily full-suite pass.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { writeFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { updatePlanStoreManifest } from './plan-store-ref.mjs'; // front-door-ok: plan 5518 prescribes flipping the retired-view manifest in fixtures.
import { seedPlanStore } from '../test-helpers/isolated-plan-repo.mjs';
import { formatContents } from './format-transform.mjs';
import { claimRef } from './coord-refs.mjs';
import { LIFECYCLE_STAMP_OWNERS } from './plan-record.mjs';
import {
  sw,
  DEFAULT_EDIT_BODY,
  makeIsolatedRepo,
  installOneShotSiblingStampHook,
  stampFrontmatterLine,
  pushSiblingCommit,
} from '../test-helpers/edit-plan-fixtures.mjs';

// Plan 5730: edit-plan refuses a lifecycle-key change unless overridden. These cases write a
// lifecycle stamp only as setup (their purpose is retry/rename/guard behavior), so they pass it.
const LIFECYCLE_OVERRIDE = ['--allow-regress', 'test: lifecycle stamp written through edit-plan'];

// plan 3341: an execModel write the shared enum doesn't recognize is refused BEFORE any
// git mutation — the whole point of importing VALID_EXEC_MODELS rather than accepting any
// string --find/--replace could write.
test('edit-plan CLI: a --find/--replace edit that writes an unrecognized execModel is refused, nothing pushed (plan 3341)', () => {
  const body = DEFAULT_EDIT_BODY.replace('summary:', 'execModel: claude\nsummary:');
  const invalidBody = body.replace('execModel: claude', 'execModel: sonet');
  const repo = makeIsolatedRepo({ body: invalidBody });
  try {
    const initialHead = repo.g('rev-parse', 'origin/master').trim();
    assert.throws(
      () =>
        execFileSync(
          'node',
          [repo.editPlan, '060', '--find', 'Body.', '--replace', 'Updated body.'],
          { cwd: repo.dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
        ),
      (e) => {
        assert.equal(e.status, 2);
        assert.match(`${e.stdout || ''}${e.stderr || ''}`, /refusing to write execModel: "sonet"/);
        return true;
      },
    );
    repo.g('fetch', '-q', 'origin', 'master');
    assert.equal(
      repo.g('rev-parse', 'origin/master').trim(),
      initialHead,
      'body-only invalid-stamp edit pushed nothing',
    );
    assert.equal(repo.g('show', `origin/master:${repo.srcRel}`), invalidBody);
    // Repair through the CLI before reusing this repo for invalid stamp changes.
    execFileSync(
      'node',
      [
        repo.editPlan,
        '060',
        '--find',
        'execModel: sonet',
        '--replace',
        'execModel: claude',
        ...LIFECYCLE_OVERRIDE,
      ],
      { cwd: repo.dir, encoding: 'utf8' },
    );
    repo.g('fetch', '-q', 'origin', 'master');
    const validHead = repo.g('rev-parse', 'origin/master').trim();
    for (const invalid of ['opus', 'sonnet']) {
      assert.throws(
        () =>
          execFileSync(
            'node',
            [
              repo.editPlan,
              '060',
              '--find',
              'execModel: claude',
              '--replace',
              `execModel: ${invalid}`,
            ],
            { cwd: repo.dir, encoding: 'utf8' },
          ),
        (e) => {
          assert.equal(e.status, 2);
          const out = `${e.stdout || ''}${e.stderr || ''}`;
          assert.ok(out.includes(`refusing to write execModel: "${invalid}"`));
          assert.match(out, /060-Infra-foo\.md/);
          return true;
        },
      );
    }
    repo.g('fetch', '-q', 'origin', 'master');
    const tree = repo.g('ls-tree', '-r', '--name-only', 'origin/master');
    assert.match(tree, /ready\/060-Infra-foo\.md$/m, 'basename untouched');
    const landed = repo.g('show', 'origin/master:docs/superpowers/plans/ready/060-Infra-foo.md');
    assert.equal(landed, body, 'nothing was pushed — original content untouched');
    assert.equal(repo.g('rev-parse', 'origin/master').trim(), validHead);
  } finally {
    repo.cleanup();
  }
});

test('edit-plan CLI: --body SUCCEEDS (guard is a no-op) when the caller re-supplies content that already matches the sibling-stamped master', () => {
  // Idempotent-retry / already-applied case: bodyBytes happens to equal what's now on
  // master (post-stamp) — must NOT be treated as a conflict.
  const repo = makeIsolatedRepo();
  try {
    // Captured BEFORE the sibling's stamp lands — the base is genuinely stale by push time,
    // but the fast-path (freshContent === bodyBytes) below is what actually lets this through.
    const baseSha = repo.g('rev-parse', `HEAD:${repo.srcRel}`).trim();
    installOneShotSiblingStampHook(repo.dir, repo.origin, repo.srcRel, 'stage: specced');
    // Must byte-match what the sibling fixture actually produces — it inserts the stamp
    // line immediately after the OPENING fence (mirrors installOneShotSiblingStampHook's
    // own `before.replace(/---\r?\n/, ...)`), i.e. BEFORE `summary:`, not after — the
    // guard's fast-path is a byte-exact compare, so key ORDER matters here.
    const alreadyLanded = DEFAULT_EDIT_BODY.replace('---\n', '---\nstage: specced\n');
    const bodyFile = join(repo.dir, '.scratch-body.md');
    writeFileSync(bodyFile, alreadyLanded);

    const out = execFileSync(
      'node',
      [repo.editPlan, '060', '--body', bodyFile, '--base-sha', baseSha, ...LIFECYCLE_OVERRIDE],
      { cwd: repo.dir, encoding: 'utf8' },
    );
    // The guard's fast-path (freshContent === bodyBytes) lets mutate() proceed to WRITE, but
    // since the write reproduces content byte-identical to the freshened base, coordWrite's
    // OWN diff-cached short-circuit then finds nothing staged — a clean no-op, not a wasted
    // push. Either outcome proves the guard didn't refuse; this is the one coordWrite itself
    // actually produces here.
    assert.match(out, /already up to date/);
    repo.g('fetch', '-q', 'origin', 'master');
    const landed = repo.g('show', `origin/master:${repo.srcRel}`);
    assert.match(landed, /^stage: specced$/m, "sibling's stamp still present (never reverted)");
  } finally {
    repo.cleanup();
  }
});

test('edit-plan CLI: (d) happy path — --base-sha captured at read time with no intervening write proceeds cleanly (plan 3244)', () => {
  const repo = makeIsolatedRepo();
  try {
    const goodSha = repo.g('rev-parse', `HEAD:${repo.srcRel}`).trim();
    const bodyFile = join(repo.dir, '.scratch-body.md');
    writeFileSync(bodyFile, DEFAULT_EDIT_BODY.replace('Body.', 'Body v2.'));
    const out = execFileSync(
      'node',
      [repo.editPlan, '060', '--body', bodyFile, '--base-sha', goodSha],
      { cwd: repo.dir, encoding: 'utf8' },
    );
    assert.match(out, /committed \+ pushed/);
    repo.g('fetch', '-q', 'origin', 'master');
    assert.match(repo.g('show', `origin/master:${repo.srcRel}`), /Body v2\./);
  } finally {
    repo.cleanup();
  }
});

test(
  'edit-plan CLI: an explicit --base-sha resolves a plan freshly minted+pushed by a SIBLING — ' +
    "present on origin/master, absent from mainDir's own checkout (plan 3244 — the auto-capture " +
    'this pinned pre-retirement, plan 1642 review fix [A], is gone; the object-store read it ' +
    'relied on is exercised the same way through an explicit --base-sha now)',
  () => {
    const repo = makeIsolatedRepo();
    try {
      const newPlanRel = 'docs/superpowers/plans/ready/062-Infra-baz.md';
      const newPlanBody = [
        '---',
        'summary: freshly minted by a sibling',
        '---',
        '',
        sw('> 🟩 **SEED-WRITE: no**'),
        '',
        '# 062-Infra-baz',
        '',
        'Original body.',
        '',
      ].join('\n');
      pushSiblingCommit(
        repo.origin,
        (sib) => writeFileSync(join(sib, newPlanRel), newPlanBody),
        'sibling: mint 062-Infra-baz',
      );

      // repo.dir's OWN checkout genuinely does not have it — never fetched/merged.
      assert.throws(() => repo.g('cat-file', '-e', `HEAD:${newPlanRel}`));

      // The base sha is resolved straight from origin/master's OBJECT STORE — `git cat-file -p`
      // (edit-plan's own resolve, below) needs only the shared object database, not a synced
      // working tree, so mainDir's own checkout being stale/never-having-seen-062 never blocks
      // this: `git fetch` then `git rev-parse origin/master:<path>`, exactly the flow
      // missingBaseShaRefusalMessage teaches.
      repo.g('fetch', '-q', 'origin', 'master');
      const baseSha = repo.g('rev-parse', `origin/master:${newPlanRel}`).trim();

      const editedBody = newPlanBody.replace('Original body.', 'Edited via explicit base-sha.');
      const bodyFile = join(repo.dir, '.scratch-062-body.md');
      writeFileSync(bodyFile, editedBody);

      // The plan resolves+lands even though mainDir's own on-disk checkout never saw 062 at
      // all — resolution happens inside the coord-checkout (cdir), freshly reset to
      // origin/master, not against mainDir's stale filesystem state.
      const out = execFileSync(
        'node',
        [repo.editPlan, '062', '--body', bodyFile, '--base-sha', baseSha],
        { cwd: repo.dir, encoding: 'utf8' },
      );
      assert.match(out, /committed \+ pushed/);

      repo.g('fetch', '-q', 'origin', 'master');
      assert.match(repo.g('show', `origin/master:${newPlanRel}`), /Edited via explicit base-sha\./);
    } finally {
      repo.cleanup();
    }
  },
);

test(
  'edit-plan CLI: a stale-base refusal on a RENAME-triggering edit publishes nothing and ' +
    'leaves no disk state behind (plan 1642 review fix [B]; plan 5400 — no checkout at all)',
  () => {
    const repo = makeIsolatedRepo();
    try {
      const baseSha = repo.g('rev-parse', `HEAD:${repo.srcRel}`).trim();
      installOneShotSiblingStampHook(repo.dir, repo.origin, repo.srcRel, 'stage: specced');
      const newBody = DEFAULT_EDIT_BODY.replace(
        '---\nsummary: Test plan for edit-plan FABLE- auto-stamp\n---',
        '---\nsummary: Test plan for edit-plan FABLE- auto-stamp\nexecModel: sol\n---',
      ).replace('Body.', 'Body v2 (unaware of the stamp).');
      const bodyFile = join(repo.dir, '.scratch-body.md');
      writeFileSync(bodyFile, newBody);

      assert.throws(
        () =>
          execFileSync(
            'node',
            [
              repo.editPlan,
              '060',
              '--body',
              bodyFile,
              '--base-sha',
              baseSha,
              ...LIFECYCLE_OVERRIDE,
            ],
            { cwd: repo.dir, encoding: 'utf8' },
          ),
        (e) => {
          const out = `${e.stdout || ''}${e.stderr || ''}`;
          assert.match(out, /stale-base/);
          return true;
        },
      );

      // plan 5400: the edit is computed from a tree reader and published as one commit, so a
      // refusal can never strand a half-done rename anywhere: the caller's checkout stays clean
      // and no disposable coord checkout is ever created.
      assert.equal(
        // tracked paths only: the test's own --body scratch file is untracked by design
        repo.g('status', '--porcelain', '--untracked-files=no').trim(),
        '',
        'the checkout must be clean after the aborted rename+refusal',
      );
      assert.equal(
        existsSync(join(repo.dir, '.claude', 'coord-worktree')),
        false,
        'edit-plan no longer materialises a coord checkout',
      );

      repo.g('fetch', '-q', 'origin', 'master');
      const tree = repo.g('ls-tree', '-r', '--name-only', 'origin/master');
      assert.match(
        tree,
        /ready\/060-Infra-foo\.md/,
        'plan NOT renamed on origin — the refusal aborted it',
      );
      assert.doesNotMatch(tree, /SOL-/, 'no SOL- rename landed');
    } finally {
      repo.cleanup();
    }
  },
);

test("edit-plan CLI: a --base-sha resolving to a LARGE (>1MB) blob does not blow node execFileSync's default maxBuffer (plan 1642 review fix [D])", () => {
  const bigBody = DEFAULT_EDIT_BODY + 'x'.repeat(2 * 1024 * 1024); // > node's default 1MB maxBuffer
  const repo = makeIsolatedRepo({ body: bigBody });
  try {
    const goodSha = repo.g('rev-parse', `HEAD:${repo.srcRel}`).trim();
    const bodyFile = join(repo.dir, '.scratch-body.md');
    writeFileSync(bodyFile, bigBody.replace('Body.', 'Body v2.'));
    const out = execFileSync(
      'node',
      [repo.editPlan, '060', '--body', bodyFile, '--base-sha', goodSha],
      { cwd: repo.dir, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 },
    );
    assert.match(out, /committed \+ pushed/);
    repo.g('fetch', '-q', 'origin', 'master');
    // repo.g's own execFileSync wrapper has no maxBuffer override (out of scope to change it
    // for this one large-blob assertion) — call git directly with a bumped maxBuffer instead.
    const landed = execFileSync('git', ['-C', repo.dir, 'show', `origin/master:${repo.srcRel}`], {
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
    });
    assert.match(landed, /Body v2\./);
  } finally {
    repo.cleanup();
  }
});

test('edit-plan CLI: in-progress/ plans are never auto-renamed even when execModel: sol is added (plan 1362)', () => {
  const body = DEFAULT_EDIT_BODY.replace('060-Infra-foo', '061-Infra-bar');
  const repo = makeIsolatedRepo({ startFolder: 'in-progress', basename: '061-Infra-bar.md', body });
  try {
    const baseSha = repo.g('rev-parse', `HEAD:${repo.srcRel}`).trim();
    const newBody = body.replace(
      '---\nsummary: Test plan for edit-plan FABLE- auto-stamp\n---',
      '---\nsummary: Test plan for edit-plan FABLE- auto-stamp\nexecModel: sol\n---',
    );
    const bodyFile = join(repo.dir, '.scratch-body.md');
    writeFileSync(bodyFile, newBody);
    const out = execFileSync(
      'node',
      [repo.editPlan, '061', '--body', bodyFile, '--base-sha', baseSha, ...LIFECYCLE_OVERRIDE],
      { cwd: repo.dir, encoding: 'utf8' },
    );
    assert.doesNotMatch(out, /renamed to/);

    repo.g('fetch', '-q', 'origin', 'master');
    const tree = repo.g('ls-tree', '-r', '--name-only', 'origin/master');
    assert.match(tree, /in-progress\/061-Infra-bar\.md/, 'unstamped basename preserved');
    assert.doesNotMatch(tree, /SOL-/, 'no auto-stamp in in-progress/');
    const newPlanBody = repo.g(
      'show',
      'origin/master:docs/superpowers/plans/in-progress/061-Infra-bar.md',
    );
    assert.match(newPlanBody, /^execModel: sol$/m, 'the frontmatter edit still lands');
  } finally {
    repo.cleanup();
  }
});

test(
  'edit-plan CLI: (b) a --base-sha predating a lane move + frontmatter stamp of the SAME plan ' +
    'still refuses — edit-plan resolves the plan by id at its NEW path, and the stale-base ' +
    'compare still fires there (the 2026-08-08 plan-2977 incident, shape 2)',
  () => {
    const repo = makeIsolatedRepo();
    try {
      const staleSha = repo.g('rev-parse', `HEAD:${repo.srcRel}`).trim();

      // A parallel session moves the plan to a new lane AND stamps its frontmatter (e.g. a
      // spec-pass) — landed on origin BEFORE our stale --body call runs.
      const newRel = repo.srcRel.replace('/ready/', '/in-progress/');
      pushSiblingCommit(
        repo.origin,
        (sib) => {
          execFileSync('git', ['-C', sib, 'mv', repo.srcRel, newRel]);
          stampFrontmatterLine(join(sib, newRel), 'stage: specced');
        },
        'sibling: lane move + spec-pass stamp',
      );

      const bodyFile = join(repo.dir, '.scratch-body.md');
      writeFileSync(bodyFile, DEFAULT_EDIT_BODY.replace('Body.', 'Body v2 (pre-move snapshot).'));

      assert.throws(
        () =>
          execFileSync('node', [repo.editPlan, '060', '--body', bodyFile, '--base-sha', staleSha], {
            cwd: repo.dir,
            encoding: 'utf8',
          }),
        (e) => {
          const out = `${e.stdout || ''}${e.stderr || ''}`;
          assert.match(out, /stale-base/);
          assert.match(out, /CLOBBER RISK/);
          assert.match(out, /stage: \(absent\) → specced/);
          return true;
        },
      );

      repo.g('fetch', '-q', 'origin', 'master');
      const tree = repo.g('ls-tree', '-r', '--name-only', 'origin/master');
      assert.match(tree, /in-progress\/060-Infra-foo\.md/, 'plan resolved+found at its NEW path');
      const landed = repo.g('show', `origin/master:${newRel}`);
      assert.match(landed, /^stage: specced$/m, "the sibling's move+stamp survives untouched");
      assert.doesNotMatch(landed, /Body v2/, 'the stale --body content never landed');
    } finally {
      repo.cleanup();
    }
  },
);

test(
  'edit-plan CLI: (c) --body with no --base-sha refuses immediately — exit 2, no coordWrite/lock ' +
    'entered, teaching message names --base-sha/rev-parse/"authored from" (plan 3244 mandatory flag). ' +
    'RED against pre-change edit-plan.mjs: it silently auto-captured a base instead of refusing.',
  () => {
    const repo = makeIsolatedRepo();
    try {
      const bodyFile = join(repo.dir, '.scratch-body.md');
      writeFileSync(bodyFile, DEFAULT_EDIT_BODY.replace('Body.', 'Body v2.'));
      assert.throws(
        () =>
          execFileSync('node', [repo.editPlan, '060', '--body', bodyFile], {
            cwd: repo.dir,
            encoding: 'utf8',
          }),
        (e) => {
          assert.equal(e.status, 2, `expected exit 2\nstdout:${e.stdout}\nstderr:${e.stderr}`);
          const out = `${e.stdout || ''}${e.stderr || ''}`;
          assert.match(out, /--base-sha/);
          assert.match(out, /rev-parse/);
          assert.match(out, /authored from/);
          return true;
        },
      );
      // Nothing pushed — origin still holds only the original seed content, and no coord lock
      // was ever taken (the refusal fires before coordWrite runs).
      repo.g('fetch', '-q', 'origin', 'master');
      assert.match(
        repo.g('show', `origin/master:${repo.srcRel}`),
        /Body\./,
        'origin untouched — no coordWrite/lock entered',
      );
    } finally {
      repo.cleanup();
    }
  },
);

for (const scenario of [
  'stale specced body',
  'archive target',
  'fenced missing stage',
  'no-fence waiver',
  'override',
  'adds text',
]) {
  test(`edit-plan CLI: plan 5387 ${scenario}`, () => {
    const live =
      DEFAULT_EDIT_BODY.replace(
        'summary:',
        `${scenario === 'archive target' ? 'execModel: fable\n' : ''}stage: specced\nsummary:`,
      ) +
      '\n## Spec-pass verdict (2026-10-27)\n\nApproved.\n\n## Session decisions\n\nKeep this.\n';
    const repo = makeIsolatedRepo({
      body: live,
      startFolder: scenario === 'archive target' ? 'archive' : 'ready',
    });
    try {
      const baseSha = repo.g('rev-parse', `HEAD:${repo.srcRel}`).trim();
      const file = join(repo.dir, '.scratch-body.md');
      let incoming = live;
      if (scenario === 'stale specced body')
        incoming = DEFAULT_EDIT_BODY.replace('summary:', 'stage: stub\nsummary:');
      if (scenario === 'override') incoming = live.split('\n## Spec-pass verdict')[0];
      if (scenario === 'fenced missing stage') incoming = live.replace('stage: specced\n', '');
      if (scenario === 'no-fence waiver') incoming = live.replace(/^---[\s\S]*?---\n/, '');
      if (scenario === 'adds text' || scenario === 'archive target')
        incoming += '\nAdditional text.\n';
      writeFileSync(file, incoming);
      const args = [repo.editPlan, '060', '--body', file, '--base-sha', baseSha];
      if (scenario === 'override') args.push('--allow-regress', 'operator approved rollback');
      if (scenario === 'no-fence waiver' || scenario === 'fenced missing stage')
        args.push('--allow-frontmatter-drop');
      const invoke = () =>
        execFileSync('node', args, {
          cwd: repo.dir,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      if (['stale specced body', 'archive target', 'fenced missing stage'].includes(scenario)) {
        assert.throws(invoke, (e) => {
          const output = `${e.stdout || ''}${e.stderr || ''}`;
          assert.match(output, /edit-plan: refusing body regression/);
          assert.doesNotMatch(output, /edit-plan: edit-plan:/);
          if (scenario === 'stale specced body') {
            assert.match(output, /stage lowered/);
            assert.match(output, /Spec-pass verdict/);
            assert.match(output, /Session decisions/);
            assert.match(output, /--find\/--replace/);
          } else
            assert.match(
              output,
              scenario === 'archive target' ? /archive target/ : /protected key: stage/,
            );
          return true;
        });
        repo.g('fetch', '-q', 'origin', 'master');
        assert.equal(repo.g('rev-parse', `origin/master:${repo.srcRel}`).trim(), baseSha);
        if (scenario === 'archive target') {
          const out = execFileSync(
            'node',
            [repo.editPlan, '060', '--find', 'Body.', '--replace', 'Updated body.'],
            { cwd: repo.dir, encoding: 'utf8' },
          );
          assert.match(out, /committed \+ pushed/);
          repo.g('fetch', '-q', 'origin', 'master');
          const pushed = repo.g('show', `origin/master:${repo.srcRel}`);
          const expected = formatContents(repo.dir, {
            tree: 'origin/master',
            contents: { [repo.srcRel]: live.replace('Body.', 'Updated body.') },
          });
          assert.equal(pushed, expected[repo.srcRel]);
          assert.match(pushed, /^execModel: fable$/m);
          // plan 6907: --set keys an archived (landed) plan to an epic step.
          const keyed = execFileSync(
            'node',
            [repo.editPlan, '060', '--set', 'epic=alpha', '--set', 'epicStep=1'],
            { cwd: repo.dir, encoding: 'utf8' },
          );
          assert.match(keyed, /committed \+ pushed/);
          repo.g('fetch', '-q', 'origin', 'master');
          const keyedCopy = repo.g('show', `origin/master:${repo.srcRel}`);
          assert.match(keyedCopy, /^epic: alpha$/m);
          assert.match(keyedCopy, /^epicStep: 1$/m);
          assert.match(keyedCopy, /^execModel: fable$/m);
        }
      } else {
        assert.match(invoke(), /committed \+ pushed/);
        repo.g('fetch', '-q', 'origin', 'master');
        if (scenario === 'override')
          assert.match(
            repo.g('log', '-1', '--format=%s', 'origin/master'),
            /\[allow-regress: operator approved rollback\]/,
          );
      }
    } finally {
      repo.cleanup();
    }
  });
}

test('plan 5485: --dry resolves a plan absent from MAIN view through the store', () => {
  const repo = makeIsolatedRepo();
  try {
    seedPlanStore(repo.dir);
    rmSync(join(repo.dir, repo.srcRel));
    repo.g('add', repo.srcRel);
    repo.g('commit', '-qm', 'remove generated view');
    const r = spawnSync(
      process.execPath,
      [repo.editPlan, '060', '--find', 'Body', '--replace', 'New', '--dry'],
      {
        cwd: repo.dir,
        encoding: 'utf8',
      },
    );
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /\[dry\] edit docs\/superpowers\/plans\//);
  } finally {
    repo.cleanup();
  }
});

// Plan 5518: all public base shapes must preserve the raw authored snapshot.
for (const shape of ['commit', 'rendered']) {
  test(`plan 5518: --body with ${shape} base`, () => {
    const repo = makeIsolatedRepo();
    try {
      const imported = seedPlanStore(repo.dir);
      const record = JSON.parse(repo.g('show', `${imported.sha}:records/060.json`));
      let base = imported.sha;
      if (shape === 'rendered') {
        updatePlanStoreManifest(repo.dir, { phase2Complete: true, evidence: { fixture: true } });
        const read = spawnSync(
          process.execPath,
          [join(repo.dir, 'scripts', 'plan-store-ref.mjs'), 'read', '060'],
          {
            cwd: repo.dir,
            encoding: 'utf8',
          },
        );
        assert.equal(read.status, 0, read.stderr);
        const rendered = JSON.parse(read.stdout).plan.text;
        assert.notEqual(rendered, record.text);
        base = execFileSync('git', ['-C', repo.dir, 'hash-object', '-w', '--stdin'], {
          encoding: 'utf8',
          input: rendered,
        }).trim();
      }
      const file = join(repo.dir, '.scratch-body.md');
      writeFileSync(file, record.text.replace('Body.', 'Body v2.'));
      const r = spawnSync(
        process.execPath,
        [repo.editPlan, '060', '--body', file, '--base-sha', base],
        {
          cwd: repo.dir,
          encoding: 'utf8',
        },
      );
      if (shape === 'commit') {
        assert.equal(r.status, 0, r.stderr);
        assert.match(r.stdout, /committed \+ pushed/);
      } else {
        assert.equal(r.status, 2, r.stderr);
        assert.match(r.stderr, /your base differs from the stored copy only/);
        assert.match(r.stderr, /plan-store-ref.mjs read 060/);
        assert.match(r.stderr, /sibling changed the Status line/);
      }
    } finally {
      repo.cleanup();
    }
  });
}

for (const shape of ['record', 'raw', 'stale-commit']) {
  test(`plan 5518: ${shape} base preserves sibling changes`, () => {
    const repo = makeIsolatedRepo();
    try {
      const initial = DEFAULT_EDIT_BODY.replace('summary:', 'priority: low\nsummary:');
      writeFileSync(join(repo.dir, repo.srcRel), initial);
      repo.g('add', repo.srcRel);
      repo.g('commit', '-qm', 'base with existing priority');
      repo.g('push', '-q', 'origin', 'master');
      const store = seedPlanStore(repo.dir);
      const read = spawnSync(
        process.execPath,
        [join(repo.dir, 'scripts', 'plan-store-ref.mjs'), 'read', '060'],
        {
          cwd: repo.dir,
          encoding: 'utf8',
        },
      );
      assert.equal(read.status, 0, read.stderr);
      const base =
        shape === 'record'
          ? repo.g('rev-parse', `${store.sha}:records/060.json`).trim()
          : shape === 'raw'
            ? JSON.parse(read.stdout).baseSha
            : store.sha;
      if (shape === 'stale-commit') {
        const sibling = spawnSync(
          process.execPath,
          [repo.editPlan, '060', '--find', 'priority: low', '--replace', 'priority: medium'],
          {
            cwd: repo.dir,
            encoding: 'utf8',
          },
        );
        assert.equal(sibling.status, 0, sibling.stderr);
      }
      const file = join(repo.dir, '.scratch-body.md');
      writeFileSync(file, initial.replace('Body.', 'Body v2.'));
      const r = spawnSync(
        process.execPath,
        [repo.editPlan, '060', '--body', file, '--base-sha', base],
        {
          cwd: repo.dir,
          encoding: 'utf8',
        },
      );
      if (shape === 'stale-commit') {
        assert.notEqual(r.status, 0);
        assert.match(r.stderr, /plan 1642 stale-base guard/);
        assert.match(r.stderr, /priority: low → medium/);
        assert.doesNotMatch(r.stderr, /\(absent\)/);
      } else {
        assert.equal(r.status, 0, r.stderr);
        assert.match(r.stdout, /committed \+ pushed/);
      }
    } finally {
      repo.cleanup();
    }
  });
}

test('plan 5518: retired view missing base teaches only the store recipe', () => {
  const repo = makeIsolatedRepo();
  try {
    seedPlanStore(repo.dir);
    updatePlanStoreManifest(repo.dir, { phase2Complete: true, evidence: { fixture: true } });
    repo.g('rm', '-r', '--', 'docs/superpowers/plans');
    repo.g('commit', '-qm', 'retire all projections');
    repo.g('push', '-q', 'origin', 'master');
    const file = join(repo.dir, '.scratch-body.md');
    writeFileSync(file, DEFAULT_EDIT_BODY);
    for (const fetchFails of [false, true]) {
      if (fetchFails) {
        repo.g('remote', 'set-url', 'origin', join(repo.dir, 'missing-remote.git'));
      }
      const r = spawnSync(process.execPath, [repo.editPlan, '060', '--body', file], {
        cwd: repo.dir,
        encoding: 'utf8',
      });
      assert.equal(r.status, 2, r.stderr);
      assert.match(r.stderr, /--body requires --base-sha/);
      assert.match(r.stderr, /plan-store-ref.mjs read 060 --raw/);
      assert.match(r.stderr, /baseSha/);
      assert.doesNotMatch(r.stderr, /origin\/master:/);
    }
  } finally {
    repo.cleanup();
  }
});

test('plan 5518: JSON markdown with text but no record identity stays markdown', () => {
  const repo = makeIsolatedRepo();
  try {
    const raw = JSON.stringify({ text: 'ordinary markdown content' });
    writeFileSync(join(repo.dir, repo.srcRel), raw);
    repo.g('add', repo.srcRel);
    repo.g('commit', '-qm', 'JSON markdown body');
    repo.g('push', '-q', 'origin', 'master');
    const base = repo.g('rev-parse', `HEAD:${repo.srcRel}`).trim();
    const file = join(repo.dir, '.scratch-body.md');
    writeFileSync(file, raw.replace('ordinary', 'updated'));
    const r = spawnSync(
      process.execPath,
      [repo.editPlan, '060', '--body', file, '--base-sha', base],
      { cwd: repo.dir, encoding: 'utf8' },
    );
    assert.equal(r.status, 0, r.stderr);
  } finally {
    repo.cleanup();
  }
});

// ── plan 6858: edit-plan --set <key>=<value> ───────────────────────────────────────────────
// Fixture-repo cases for the key-setting mode; the parse and selectMode cases are in
// edit-plan.test.mjs. Plans 060 (primary), 070 and 071 sit in ready/ of the isolated repo.
const SET_PLAN_BODY = (n, name) =>
  [
    '---',
    `summary: Test plan ${n} for edit-plan --set`,
    '---',
    '',
    sw('> 🟩 **SEED-WRITE: no**'),
    '',
    '**Status:** 📋 READY — opened 2026-07-04.',
    '',
    `# ${n}-Infra-${name}`,
    '',
    'Body.',
    '',
  ].join('\n');

function seedSetPlans(repo, numbers = ['070', '071']) {
  const rels = {};
  for (const n of numbers) {
    const rel = `docs/superpowers/plans/ready/${n}-Infra-x${n}.md`;
    writeFileSync(join(repo.dir, rel), SET_PLAN_BODY(n, `x${n}`));
    repo.g('add', rel);
    rels[n] = rel;
  }
  repo.g('commit', '-qm', 'seed more plans');
  repo.g('push', '-q', 'origin', 'master');
  return rels;
}

// A parentless claim commit for plan `planId`, the shape claim-plan writes.
function pushSetClaim(repo, planId, sessionUuid) {
  const msg = [
    `claim plan=${planId}`,
    `session=${sessionUuid}`,
    'host=test-host',
    'iso=2026-07-19T00:00:00.000Z',
  ].join('\n');
  const sha = repo.g('commit-tree', '4b825dc642cb6eb9a060e54bf8d69288fbee4904', '-m', msg).trim();
  repo.g('push', '-q', 'origin', `${sha}:${claimRef(planId)}`);
}

const ME = 'aaaaaaaa-1111-2222-3333-444444444444';
function runSet(repo, args, { session = ME } = {}) {
  const env = { ...process.env };
  for (const name of [
    'COORD_SESSION_ID',
    'CLAUDE_CODE_SESSION_ID',
    'CODEX_SESSION_ID',
    'CODEX_THREAD_ID',
    'GROK_SESSION_ID',
  ])
    delete env[name];
  const r = spawnSync(process.execPath, [repo.editPlan, ...args], {
    cwd: repo.dir,
    encoding: 'utf8',
    env: { ...env, CLAUDE_CODE_SESSION_ID: session },
  });
  return { code: r.status ?? 1, stdout: r.stdout || '', stderr: r.stderr || '' };
}
const originTip = (repo) => {
  repo.g('fetch', '-q', 'origin', 'master');
  return repo.g('rev-parse', 'origin/master').trim();
};
const originCount = (repo) => {
  repo.g('fetch', '-q', 'origin', 'master');
  return Number(repo.g('rev-list', '--count', 'origin/master').trim());
};
const originFile = (repo, rel) => repo.g('show', `origin/master:${rel}`);
const keyLines = (text, key) => text.split(/\r?\n/).filter((l) => l.startsWith(`${key}:`));

test('plan 6858: --set sets a missing key, changes an existing one, and a repeat is a no-op', () => {
  const repo = makeIsolatedRepo();
  try {
    const a = runSet(repo, ['060', '--set', 'epic=uk-pages']);
    assert.equal(a.code, 0, a.stderr);
    assert.deepEqual(keyLines(originFile(repo, repo.srcRel), 'epic'), ['epic: uk-pages']);
    assert.equal(
      repo.g('log', '-1', '--format=%s', 'origin/master').trim(),
      'docs(plans): set epic=uk-pages on 060-Infra-foo.md',
    );

    const b = runSet(repo, ['060', '--set', 'epic=other-epic']);
    assert.equal(b.code, 0, b.stderr);
    assert.deepEqual(keyLines(originFile(repo, repo.srcRel), 'epic'), ['epic: other-epic']);

    const tip = originTip(repo);
    const c = runSet(repo, ['060', '--set', 'epic=other-epic']);
    assert.equal(c.code, 0, c.stderr);
    assert.match(c.stdout, /already up to date/);
    assert.equal(originTip(repo), tip, 'a repeat adds no commit');
  } finally {
    repo.cleanup();
  }
});

test('plan 6858: --set on every lifecycle stamp key refuses with the lifecycle message and writes nothing', () => {
  const repo = makeIsolatedRepo();
  try {
    const tip = originTip(repo);
    for (const key of Object.keys(LIFECYCLE_STAMP_OWNERS)) {
      const value = key === 'execModel' ? 'claude' : 'x-value';
      const r = runSet(repo, ['060', '--set', `${key}=${value}`]);
      assert.notEqual(r.code, 0, `${key} must refuse`);
      assert.match(r.stderr, new RegExp(`refusing to change lifecycle field ${key} `), key);
      assert.match(r.stderr, /owned by node scripts\//, key);
      assert.equal(originTip(repo), tip, `${key} wrote nothing`);
    }
  } finally {
    repo.cleanup();
  }
});

test('plan 6858: --set refuses the generated Blocked-by mirror keys and bad epic values with exit 2, before any publish', () => {
  const repo = makeIsolatedRepo();
  try {
    const tip = originTip(repo);
    for (const pair of [
      'blockedBy=5',
      'blockedReason=x',
      'blockedSince=2026-11-28',
      'epic=Bad_Value',
      'epic=Bad Value',
      'epicStep=0',
      'epicStep=two',
    ]) {
      const r = runSet(repo, ['060', '--set', pair]);
      assert.equal(r.code, 2, `${pair}\n${r.stderr}`);
      assert.match(r.stderr, /edit-plan: --set/, pair);
    }
    assert.equal(originTip(repo), tip, 'nothing was published');
  } finally {
    repo.cleanup();
  }
});

test('plan 6858: --set with --body or --find is a usage error (exit 2)', () => {
  const repo = makeIsolatedRepo();
  try {
    const tip = originTip(repo);
    for (const extra of [
      ['--body', 'x.md', '--base-sha', 'abc'],
      ['--find', 'Body.', '--replace', 'x'],
      ['--find', 'Body.'],
    ]) {
      const r = runSet(repo, ['060', '--set', 'epic=none', ...extra]);
      assert.equal(r.code, 2, r.stderr);
      assert.match(r.stderr, /mutually exclusive|cannot be combined/);
    }
    assert.equal(originTip(repo), tip);
  } finally {
    repo.cleanup();
  }
});

test('plan 6858: two --set pairs land in one commit, and --also applies them to more plans in that commit', () => {
  const repo = makeIsolatedRepo();
  try {
    const rels = seedSetPlans(repo);
    const before = originCount(repo);
    const r = runSet(repo, [
      '060',
      '--set',
      'epic=uk-pages',
      '--set',
      'epicStep=2',
      '--also',
      '070',
      '071',
    ]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(originCount(repo), before + 1, 'one commit for all three plans and both pairs');
    for (const rel of [repo.srcRel, rels['070'], rels['071']]) {
      const text = originFile(repo, rel);
      assert.deepEqual(keyLines(text, 'epic'), ['epic: uk-pages'], rel);
      assert.deepEqual(keyLines(text, 'epicStep'), ['epicStep: 2'], rel);
    }
    assert.equal(
      repo.g('log', '-1', '--format=%s', 'origin/master').trim(),
      'docs(plans): set epic=uk-pages, epicStep=2 on 060-Infra-foo.md and 2 more',
    );
  } finally {
    repo.cleanup();
  }
});

test('plan 6858: epicStep needs a real epic and epic=none drops the step, for the primary and --also plans, in one commit', () => {
  const repo = makeIsolatedRepo();
  try {
    const rels = seedSetPlans(repo, ['070']);
    // epicStep on a plan with no epic refuses and publishes nothing
    let tip = originTip(repo);
    const bare = runSet(repo, ['060', '--set', 'epicStep=2']);
    assert.notEqual(bare.code, 0, bare.stderr);
    assert.match(bare.stderr, /060-Infra-foo\.md/);
    assert.match(bare.stderr, /--set epic=<slug>/);
    assert.equal(originTip(repo), tip, 'a refused step wrote nothing');

    // a plan with a slug epic takes a step alone; an --also plan with no epic refuses the WHOLE call
    assert.equal(runSet(repo, ['060', '--set', 'epic=uk-pages']).code, 0);
    tip = originTip(repo);
    const alsoBare = runSet(repo, ['060', '--set', 'epicStep=2', '--also', '070']);
    assert.notEqual(alsoBare.code, 0, alsoBare.stderr);
    assert.match(alsoBare.stderr, /070-Infra-x070\.md/);
    assert.equal(originTip(repo), tip, 'the primary was not written either');
    const alone = runSet(repo, ['060', '--set', 'epicStep=2']);
    assert.equal(alone.code, 0, alone.stderr);
    assert.deepEqual(keyLines(originFile(repo, repo.srcRel), 'epicStep'), ['epicStep: 2']);

    // epic and epicStep in the same call work on every plan of the call
    assert.equal(
      runSet(repo, ['060', '--set', 'epic=uk-pages', '--set', 'epicStep=3', '--also', '070']).code,
      0,
    );
    assert.deepEqual(keyLines(originFile(repo, rels['070']), 'epicStep'), ['epicStep: 3']);

    // epic=none drops the step on both plans, in one commit, and says so once per plan
    const before = originCount(repo);
    const none = runSet(repo, ['060', '--set', 'epic=none', '--also', '070']);
    assert.equal(none.code, 0, none.stderr);
    assert.equal(originCount(repo), before + 1, 'one commit');
    for (const rel of [repo.srcRel, rels['070']]) {
      const text = originFile(repo, rel);
      assert.deepEqual(keyLines(text, 'epic'), ['epic: none'], rel);
      assert.deepEqual(keyLines(text, 'epicStep'), [], rel);
    }
    assert.equal(none.stdout.split('\n').filter((l) => /epicStep was dropped/.test(l)).length, 2);
    assert.match(none.stdout, /060-Infra-foo\.md: epic=none/);
    assert.match(none.stdout, /070-Infra-x070\.md: epic=none/);

    // review r2: a malformed epic value is no real epic, so a step on it refuses too
    repo.g('pull', '-q', '--rebase', 'origin', 'master');
    const extra = {
      '080': ['epic: Bad Value'],
      '081': ['epic: uk-pages', 'epicStep: 1', 'epicStep: 2'],
    };
    for (const [n, lines] of Object.entries(extra)) {
      const rel = `docs/superpowers/plans/ready/${n}-Infra-x${n}.md`;
      writeFileSync(
        join(repo.dir, rel),
        SET_PLAN_BODY(n, `x${n}`).replace('---\nsummary', `---\n${lines.join('\n')}\nsummary`),
      );
      repo.g('add', rel);
      rels[n] = rel;
    }
    repo.g('commit', '-qm', 'seed epic edge plans');
    repo.g('push', '-q', 'origin', 'master');
    tip = originTip(repo);
    const bad = runSet(repo, ['080', '--set', 'epicStep=2']);
    assert.notEqual(bad.code, 0, bad.stderr);
    assert.match(bad.stderr, /080-Infra-x080\.md/);
    assert.match(bad.stderr, /Bad Value/);
    assert.equal(originTip(repo), tip, 'a step on a malformed epic wrote nothing');

    // review r2: epic=none leaves no epicStep line behind, even when the key is written twice
    const twice = runSet(repo, ['081', '--set', 'epic=none']);
    assert.equal(twice.code, 0, twice.stderr);
    assert.deepEqual(keyLines(originFile(repo, rels['081']), 'epicStep'), []);
  } finally {
    repo.cleanup();
  }
});

test('plan 6858: --set on a plan claimed by another session refuses naming the holder; --claimed-override writes it and stamps the reason', () => {
  const repo = makeIsolatedRepo();
  try {
    pushSetClaim(repo, '060', 'ffffffff-0000-0000-0000-000000000000');
    const tip = originTip(repo);
    const refused = runSet(repo, ['060', '--set', 'epic=none']);
    assert.equal(refused.code, 2, refused.stderr);
    assert.match(refused.stderr, /CLAIMED by session ffffffff-0000/);
    assert.match(refused.stderr, /--claimed-override/);
    assert.equal(originTip(repo), tip, 'a refused set writes nothing');

    const ok = runSet(repo, [
      '060',
      '--set',
      'epic=none',
      '--claimed-override',
      'epic key, first fill',
    ]);
    assert.equal(ok.code, 0, ok.stderr);
    assert.deepEqual(keyLines(originFile(repo, repo.srcRel), 'epic'), ['epic: none']);
    assert.match(
      repo.g('log', '-1', '--format=%s', 'origin/master'),
      /\[claimed-override: epic key, first fill\]/,
    );
  } finally {
    repo.cleanup();
  }
});

test('plan 6858: a claimed plan named through --also refuses the same way and the override covers it', () => {
  const repo = makeIsolatedRepo();
  try {
    const rels = seedSetPlans(repo, ['070']);
    pushSetClaim(repo, '070', 'ffffffff-0000-0000-0000-000000000000');
    const tip = originTip(repo);
    const refused = runSet(repo, ['060', '--set', 'epic=none', '--also', '070']);
    assert.equal(refused.code, 2, refused.stderr);
    assert.match(refused.stderr, /CLAIMED by session ffffffff-0000/);
    assert.match(refused.stderr, /070-Infra-x070\.md/);
    assert.equal(originTip(repo), tip, 'the unclaimed primary was not written either');

    const ok = runSet(repo, [
      '060',
      '--set',
      'epic=none',
      '--also',
      '070',
      '--claimed-override',
      'epic key, first fill',
    ]);
    assert.equal(ok.code, 0, ok.stderr);
    assert.deepEqual(keyLines(originFile(repo, repo.srcRel), 'epic'), ['epic: none']);
    assert.deepEqual(keyLines(originFile(repo, rels['070']), 'epic'), ['epic: none']);
    assert.match(repo.g('log', '-1', '--format=%s', 'origin/master'), /\[claimed-override: /);
  } finally {
    repo.cleanup();
  }
});
