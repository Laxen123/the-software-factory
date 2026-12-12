// New test file justification: isolate slow fixture-repo cases so the existing name-paired file stays within its push budget.
// Plan 5687: these cases are deliberately not push-paired (cost); they run in the daily full-suite pass.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { seedPlanStore, runTool as runStamp } from '../test-helpers/isolated-plan-repo.mjs';
import { updatePlanStoreManifest } from './plan-store-ref.mjs'; // front-door-ok: plan 5518 prescribes flipping the retired-view manifest in fixtures.
import {
  mkdtempSync,
  DEFAULT_BODY,
  makeIsolatedRepo,
  addBlockerPlan,
  axisSnippet,
  writeHarness,
} from '../test-helpers/stamp-lib-fixtures.mjs';

// Plan 5387: origin containment and committed blob identity are separate promises.
for (const rewrite of [false, true]) {
  test(`plan 5387: ${rewrite ? 'rewritten commit fails before postPush' : 'CRLF working body with LF attributes carries stampSha'}`, () => {
    const repo = makeIsolatedRepo();
    const aux = mkdtempSync(join(tmpdir(), 'stamplib-blob-'));
    try {
      writeFileSync(join(repo.dir, '.gitattributes'), '* text=auto eol=lf\n');
      repo.g('config', 'core.attributesFile', join(repo.dir, '.gitattributes'));
      repo.g('add', '.gitattributes');
      repo.g('commit', '-qm', 'configure LF normalization');
      repo.g('push', '-q', 'origin', 'master');
      if (rewrite) {
        // plan 5400 Phase 2 step B: the stamp is a blob-level publish (no `git commit`, so no
        // post-commit hook can amend it any more). What can still make the published blob differ
        // from the body the stamp computed is a clean filter applied when the blob is hashed —
        // here one that replaces every plan file's content outright.
        writeFileSync(
          join(repo.dir, '.gitattributes'),
          '* text=auto eol=lf\ndocs/superpowers/plans/** filter=rewrite\n',
        );
        repo.g(
          'config',
          'filter.rewrite.clean',
          "cat >/dev/null; printf 'rewritten committed body\\n'",
        );
      }
      const axis = axisSnippet('axis-a', 'cloudExec', 'true')
        .replace(
          "seedWrite: false\\ncloudExec: true')",
          "seedWrite: false\\ncloudExec: true').replace(/\\r?\\n/g, '\\r\\n')",
        )
        .replace(
          'preflight: () => {},',
          "preflight: () => {}, postPush: () => console.log('POST_PUSH_RAN'),",
        );
      const harness = writeHarness(
        repo,
        [
          "import { stampFrontmatterAxis } from './stamp-lib.mjs';",
          `const result = await stampFrontmatterAxis({ idOrName: '1000', dry: false, axes: [${axis}] });`,
          "console.log('STAMP_SHA:' + result.stampSha);",
        ].join('\n'),
      );
      const res = runStamp(repo.dir, [], harness);
      repo.g('fetch', '-q', 'origin', 'master');
      const sha = repo.g('rev-parse', 'origin/master').trim();
      if (rewrite) {
        assert.notEqual(res.code, 0);
        assert.ok(res.stderr.includes(sha), res.stderr);
        assert.ok(res.stderr.includes(repo.srcRel), res.stderr);
        assert.match(res.stderr, /differs from the written body/);
        assert.doesNotMatch(res.stdout, /POST_PUSH_RAN/);
      } else {
        assert.equal(res.code, 0, res.stderr);
        assert.ok(res.stdout.includes('STAMP_SHA:' + sha), res.stdout);
        assert.match(res.stdout, /POST_PUSH_RAN/);
      }
    } finally {
      repo.cleanup();
      rmSync(aux, { recursive: true, force: true });
    }
  });
}

test('T2: a single-axis call (no `axes`, no `move`) is byte-identical to the pre-3973 shape', () => {
  const repo = makeIsolatedRepo();
  try {
    const harness = writeHarness(
      repo,
      [
        "import { stampFrontmatterAxis } from './stamp-lib.mjs';",
        "await stampFrontmatterAxis({ idOrName: '1000', dry: false, tool: 'legacy-tool', regenIndex: false,",
        '  preflight: () => {},',
        "  mutateBody: (body) => body.replace('seedWrite: false', 'seedWrite: false\\nexecModel: fable'),",
        "  commitSubject: () => 'docs(plans): stamp 1000-Other-foo.md execModel: fable',",
        "  dryPreview: () => ['[dry] set execModel: fable'] });",
        '',
      ].join('\n'),
    );
    const res = runStamp(repo.dir, [], harness);
    assert.equal(res.code, 0, res.stderr);
    const subject = repo.g('log', '-1', '--format=%s', 'origin/master').trim();
    // The COMBINED-form subject builder must never engage for a single axis with no move —
    // the commit subject is that one axis's own commitSubject(ctx) output, unchanged.
    assert.equal(subject, 'docs(plans): stamp 1000-Other-foo.md execModel: fable');
    assert.match(repo.g('log', '-1', '--format=%B', 'origin/master'), /Coord-Write: legacy-tool/);
  } finally {
    repo.cleanup();
  }
});

// plan 4249 — infra-debt 2026-09-26 `stamp-exec-model-reports-pushed-after-lost-nonff-retry`:
// stamp-exec-model printed `! [rejected] HEAD -> master (non-fast-forward)`, then on its retry
// `Everything up-to-date`, then "committed + pushed", exit 0 — with the commit on origin nowhere.
// Reproduced here with REAL git end to end, through a pre-push hook in the isolated repo (plan
// 5400 Phase 2 step B: the stamp is a coordWrite, which never runs `git commit`, so the old
// post-commit hooks never fire; its pushes still run pre-push):
//   push #1: a sibling lands on origin first (the lease push is rejected, a genuine non-ff), and
//     the hook redirects later pushes (remote.origin.pushurl) to a decoy cloned from origin
//     AFTER the sibling;
//   push #2 (the retry, recomputed on the sibling's tip): lands on the decoy, exits 0, while
//     ORIGIN never receives it.
// Before plan 4249 the stamp exited 0 here; now the post-push verify must fail it.
test('plan 4249: a non-ff retry whose push lands somewhere other than origin FAILS the stamp (infra-debt stamp-exec-model shape)', () => {
  const repo = makeIsolatedRepo();
  const aux = mkdtempSync(join(tmpdir(), 'stamplib-lost-'));
  try {
    const fwd = (p) => p.replace(/\\/g, '/');
    const sib = join(aux, 'sib');
    execFileSync('git', ['clone', '-q', repo.origin, sib]);
    const sg = (...a) => execFileSync('git', ['-C', sib, ...a], { encoding: 'utf8' });
    sg('config', 'user.email', 'sib@t.t');
    sg('config', 'user.name', 'sib');
    writeFileSync(join(sib, 'sibling.txt'), 'sibling\n');
    sg('add', 'sibling.txt');
    sg('commit', '-qm', 'sibling lands first');
    const decoy = join(aux, 'decoy.git');
    const hooks = join(aux, 'hooks');
    mkdirSync(hooks);
    const state = join(aux, 'count');
    writeFileSync(
      join(hooks, 'pre-push'),
      [
        '#!/bin/sh',
        `n=$(cat "${fwd(state)}" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "${fwd(state)}"`,
        'if [ "$n" = 1 ]; then',
        `  (unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_PREFIX; git -C "${fwd(sib)}" push -q origin master && git clone -q --bare "${fwd(repo.origin)}" "${fwd(decoy)}") || exit 1`,
        `  git config remote.origin.pushurl "${fwd(decoy)}"`,
        'fi',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    repo.g('config', 'core.hooksPath', fwd(hooks));
    const harness = writeHarness(
      repo,
      [
        "import { stampFrontmatterAxis } from './stamp-lib.mjs';",
        `await stampFrontmatterAxis({ idOrName: '1000', dry: false, axes: [${axisSnippet('stamp-exec-model', 'execModel', 'fable')}] });`,
        '',
      ].join('\n'),
    );
    const res = runStamp(repo.dir, [], harness);
    assert.notEqual(
      res.code,
      0,
      `a lost commit must fail the stamp, never report pushed:\n${res.stdout}`,
    );
    assert.match(
      res.stderr,
      /coordWrite\(stamp-exec-model\): pushed [0-9a-f]+ but origin\/master .*does NOT contain it/,
    );
    repo.g('fetch', '-q', 'origin', 'master');
    assert.match(
      repo.g('log', '--format=%s', 'origin/master'),
      /sibling lands first/,
      'the non-ff was real',
    );
    assert.doesNotMatch(
      repo.g('show', 'origin/master:docs/superpowers/plans/ready/1000-Other-foo.md'),
      /^execModel: fable$/m,
      'origin never received the stamp',
    );
  } finally {
    repo.cleanup();
    rmSync(aux, { recursive: true, force: true });
  }
});

// plan 4324: applyLaneMoveBody runs the moved body through blocked-by-lib's syncBlockedByMirror
// (the same authority move-plan.mjs uses), so the combined stamp+move sets the
// blockedBy/blockedReason frontmatter mirror on a waiting-blocked/ target and strips it on
// any other target.
test('plan 4324: --move waiting-blocked sets the blockedBy/blockedReason mirror in the same commit', () => {
  // A config-less fixture's mutation-banner label is coord-config's neutral default
  // (DATA-WRITE), and rewriteBlockedByHeader anchors the Blocked-by line on that banner.
  const repo = makeIsolatedRepo({ body: DEFAULT_BODY.replace('SEED-WRITE', 'DATA-WRITE') });
  try {
    addBlockerPlan(repo);
    const boardRel = 'handoff-board.md';
    writeFileSync(
      join(repo.dir, boardRel),
      '<!-- BOARD-START -->\n| Worktree | Tip | State | Plan | Touched | Resume |\n|---|---|---|---|---|---|\n| 1000-Other-foo | tip | 🔄 ACTIVE | `ready/1000-Other-foo.md` | today | resume |\n<!-- BOARD-END -->',
    );
    repo.g('add', boardRel);
    repo.g('commit', '-qm', 'active metadata');
    repo.g('push', '-q', 'origin', 'master');

    const harness = writeHarness(
      repo,
      [
        "import { stampFrontmatterAxis } from './stamp-lib.mjs';",
        `await stampFrontmatterAxis({ idOrName: '1000', dry: false, axes: [${axisSnippet('axis-a', 'execModel', 'fable')}], move: { target: 'waiting-blocked', blockedBy: 'plan 777 landing' } });`,
        '',
      ].join('\n'),
    );
    const res = runStamp(repo.dir, [], harness);
    assert.equal(res.code, 0, res.stderr);
    const body = repo.g(
      'show',
      'origin/master:docs/superpowers/plans/waiting-blocked/1000-Other-foo.md',
    );
    assert.match(body, /^\*\*Blocked-by:\*\* plan 777 landing$/m);
    assert.match(body, /^blockedBy: \["\[\[777-Other-blocker\]\]"\]$/m);
    assert.match(body, /^blockedReason: "plan 777 landing"$/m);
    // plan 5741 task 4 (S19/S24): the row stores no session state, so the move writes no PAUSED
    // intent stamp into it (the pause is a claim event after the publish; no claim here).
    const board = repo.g('show', 'origin/master:handoff-board.md');
    assert.doesNotMatch(board, /intent-claim/, 'the removed PAUSED intent stamp is not written');
    assert.match(board, /`waiting-blocked\/1000-Other-foo\.md`/, 'the row is repathed');
  } finally {
    repo.cleanup();
  }
});

test('plan 5448: stamp, edit and move publish records while master and a dirty projection stay unchanged', () => {
  const repo = makeIsolatedRepo();
  try {
    const master = repo.g('rev-parse', 'origin/master').trim();
    const harness = writeHarness(
      repo,
      [
        // front-door-ok: the real harness activates its fixture through the documented public import API.
        "import { importPlanStore, readPlanSnapshot } from './plan-store-ref.mjs';",
        "import { stampFrontmatterAxis } from './stamp-lib.mjs';",
        "import { writeFileSync } from 'node:fs';",
        'importPlanStore(process.cwd(), { ready: true });',
        `writeFileSync(${JSON.stringify(repo.srcRel)}, ${JSON.stringify('local projection draft\n')});`,
        `const result = await stampFrontmatterAxis({ idOrName: '1000', dry: false, axes: [${axisSnippet('axis-a', 'cloudExec', 'true')}] });`,
        "console.log('STAMP:' + result.stampSha);",
        "console.log('BODY:' + readPlanSnapshot(process.cwd()).readPlan('1000').text);",
      ].join('\n'),
    );
    const stamped = runStamp(repo.dir, [], harness);
    assert.equal(stamped.code, 0, stamped.stdout + stamped.stderr);
    assert.match(stamped.stdout, /cloudExec: true/);
    const stampedSha = /STAMP:([a-f0-9]+)/.exec(stamped.stdout)[1];
    assert.equal(repo.g('rev-parse', 'origin/master').trim(), master);
    assert.equal(repo.g('rev-list', '--count', `${master}..origin/master`).trim(), '0');
    const edited = runStamp(
      repo.dir,
      ['1000', '--find', 'Body.', '--replace', 'Edited body.'],
      repo.toolPath('edit-plan.mjs'),
    );
    assert.equal(edited.code, 0, edited.stdout + edited.stderr);
    const moved = runStamp(
      repo.dir,
      [
        '1000',
        'waiting-operator',
        '--blocked-by',
        '[axis: manual] test operator decision',
        '--unblock',
        'manual',
      ],
      repo.toolPath('move-plan.mjs'),
    );
    assert.equal(moved.code, 0, moved.stdout + moved.stderr);
    const inspect = writeHarness(
      repo,
      [
        "import { readPlanSnapshot } from './plan-store-ref.mjs';",
        "const s = readPlanSnapshot(process.cwd()); console.log(JSON.stringify(s.readPlan('1000')));",
      ].join('\n'),
    );
    const observed = runStamp(repo.dir, [], inspect);
    assert.equal(observed.code, 0, observed.stderr);
    const record = JSON.parse(observed.stdout.trim());
    assert.equal(record.statusFolder, 'waiting-operator');
    assert.match(record.text, /Edited body\./);
    assert.equal(repo.g('rev-parse', 'origin/master').trim(), master);
    assert.equal(
      repo.g('rev-list', '--count', `${stampedSha}..refs/remotes/origin/coord/plans`).trim(),
      '2',
    );
    assert.equal(repo.g('status', '--porcelain', '--', repo.srcRel).trim().slice(0, 1), 'M');
  } finally {
    repo.cleanup();
  }
});

for (const phase2Complete of [false, true]) {
  test(`plan 5518: raw STUB status verifies after a store stamp + move (phase2=${phase2Complete})`, () => {
    const repo = makeIsolatedRepo();
    try {
      // The 5519 shape: a STUB-minted Status line and a lane move. The move rewrites the Status
      // line in the computed body, while the store writer keeps the stored raw Status block.
      const pendingRel = 'docs/superpowers/plans/pending-approval/1000-Other-foo.md';
      repo.g('mv', repo.srcRel, pendingRel);
      writeFileSync(
        join(repo.dir, pendingRel),
        DEFAULT_BODY.replace('READY — opened', 'STUB — opened'),
      );
      repo.g('add', pendingRel);
      repo.g('commit', '-qm', 'mint STUB status in pending-approval/');
      repo.g('push', '-q', 'origin', 'master');
      seedPlanStore(repo.dir);
      updatePlanStoreManifest(repo.dir, { phase2Complete, evidence: { fixture: true } });
      const harness = writeHarness(
        repo,
        [
          "process.env.COORD_SESSION_ID = 'fixture-5518';",
          "import { stampFrontmatterAxis } from './stamp-lib.mjs';",
          `await stampFrontmatterAxis({ idOrName: '1000', dry: false, axes: [${axisSnippet('axis-a', 'cloudExec', 'true')}], move: { target: 'ready' } });`,
        ].join('\n'),
      );
      const r = runStamp(repo.dir, [], harness);
      assert.equal(r.code, 0, r.stderr);
    } finally {
      repo.cleanup();
    }
  });
}
