// Plan 5687: these cases are deliberately not push-paired because of their cost; they run in the daily full-suite pass.
// New test file justification: isolate slow fixture-repo cases that the paired file cannot host within its 60-second push budget.
import { scrubGitRepoSelectors } from './child-env.mjs';
// scripts/next-plan-id.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { rmSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import {
  allocatePlanId,
  nextIdFromRepo,
  nextIdWithFloor,
  readPlanIdFloor,
  buildClaimOps,
  doClaim,
  _getLoadConfigCallCount,
  _resetLoadConfigCallCount,
} from './next-plan-id.mjs';
import {
  readFrontmatterSummary,
  readFrontmatterKey,
  upsertFrontmatterKey,
} from './build-index-lib.mjs';
import { indexIsCurrent, regenerateIndex } from './build-index.mjs';
// loadCoordConfig is used directly against isolated fixture roots below (never against this
// repo's own root) — e.g. the config-read-count test that snapshots r.seed's own config.
import { loadCoordConfig } from './coord-config.mjs';

import {
  mkdtempSync,
  CLI,
  sw,
  writeVetappCategoryConfig,
  writeVetappEvidenceGateConfig,
  DEFAULT_SEG,
  makeCheckout,
  claimVia,
  makeMutationBannerFlagCheckout,
} from '../test-helpers/next-plan-id-fixtures.mjs';

scrubGitRepoSelectors();

// plan 338: clear inherited GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE so the temp-repo
// helpers below honour `git -C <tmpdir>` / `cwd` even when this suite runs inside
// a git hook (which exports those vars and would otherwise redirect git ops onto
// the real repo — shared user.name corruption + junk commits, proven 2026-06-04).
for (const k of [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
])
  delete process.env[k];

// Push a plan file `<id>-<cat>-<slug>.md` to the bare `remote`'s master from a
// throwaway clone — simulating a parallel session that won the id while we were
// mid-claim. File-only (no INDEX bullet): the ff-dup guard keys on the filename,
// and `nextIdFromRepo` re-scans it via ls-tree on the next attempt.
function landSibling(remote, id, cat, slug) {
  const sib = mkdtempSync(join(tmpdir(), 'nextid-sib-'));
  const g = (...a) => execFileSync('git', ['-C', sib, ...a], { encoding: 'utf8' });
  execFileSync('git', ['clone', '-q', '-b', 'master', remote, sib]);
  g('config', 'user.email', 's@s.s');
  g('config', 'user.name', 'S');
  const dir = join(sib, 'docs', 'superpowers', 'plans', 'ready');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}-${cat}-${slug}.md`), `# sibling ${id}\n`);
  g('add', '-A');
  g('commit', '-qm', `sibling ${id}`);
  g('push', '-q', 'origin', 'HEAD:master');
  rmSync(sib, { recursive: true, force: true });
}

// plan 3999 review fix round 1 (key 8116d5): push arbitrary CONTENT to an exact repo-relative
// path on the bare `remote`'s master from a throwaway clone, bypassing next-plan-id.mjs entirely
// — the regression-pin test below uses this to simulate the grandfathered-corpus shape (a plan
// already on origin with a bare `priority: high`, pre-dating the `priorityBy:` requirement)
// without going through a gate that would (correctly) refuse to author it fresh.
function landFileContent(remote, relPath, content) {
  const sib = mkdtempSync(join(tmpdir(), 'nextid-sib-'));
  const g = (...a) => execFileSync('git', ['-C', sib, ...a], { encoding: 'utf8' });
  execFileSync('git', ['clone', '-q', '-b', 'master', remote, sib]);
  g('config', 'user.email', 's@s.s');
  g('config', 'user.name', 'S');
  const full = join(sib, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
  g('add', '-A');
  g('commit', '-qm', `hand-stamp ${relPath}`);
  g('push', '-q', 'origin', 'HEAD:master');
  rmSync(sib, { recursive: true, force: true });
}

test('claim bumps past a sibling id that landed in the read→push window (ff-dup guard, plan 777)', async () => {
  const r = makeCheckout(); // origin max id = 229 → next 230
  try {
    const bodyFile = join(r.seed, 'body.md');
    writeFileSync(bodyFile, sw('> 🟩 SEED-WRITE: NO\n\n# Race plan\n\nbody\n'));
    const ops = buildClaimOps(r.seed, {
      category: 'UI',
      slug: 'mine',
      body: bodyFile,
      blurb: 'my plan',
    });
    // Wrap scanIds: the FIRST scan reads origin (max 229 → 230); right AFTER that
    // read, a sibling lands 230 on origin — the exact ff-dup window. The freshen
    // coordWrite's mutate then reads the tip carrying the sibling 230, and
    // the guard must bump us to 231 instead of pushing a duplicate 230.
    const realScan = ops.scanIds;
    let scans = 0;
    ops.scanIds = () => {
      const id = realScan();
      if (scans++ === 0) landSibling(r.remote, '230', 'DQ', 'sibling');
      return id;
    };

    const res = await allocatePlanId(ops);
    assert.equal(res.id, '231', 'claim bumped past the sibling 230');
    assert.equal(res.attempts, 2, 'one bump (attempt 1 detected the dup, attempt 2 won)');

    // On origin: our 231 plus the sibling 230, each exactly once — no duplicate id.
    execFileSync('git', ['-C', r.seed, 'fetch', '-q', 'origin', 'master']);
    const tree = execFileSync(
      'git',
      [
        '-C',
        r.seed,
        'ls-tree',
        '-r',
        '--name-only',
        'origin/master',
        '--',
        'docs/superpowers/plans',
      ],
      { encoding: 'utf8' },
    );
    assert.match(
      tree,
      /pending-approval\/231-UI-mine\.md/,
      'our claim landed as 231 (default mint → pending-approval/, plan 1022)',
    );
    assert.match(tree, /ready\/230-DQ-sibling\.md/, 'the sibling 230 is intact');
    const count = (re) => (tree.match(re) || []).length;
    assert.equal(count(/(?:^|\/)230-[A-Za-z][\w.-]*\.md$/gm), 1, 'exactly one 230-* file');
    assert.equal(count(/(?:^|\/)231-[A-Za-z][\w.-]*\.md$/gm), 1, 'exactly one 231-* file');

    // And the INDEX bullet points at 231, not a duplicated 230.
    const index = execFileSync('git', ['-C', r.seed, 'show', 'origin/master:docs/INDEX.md'], {
      encoding: 'utf8',
    });
    assert.equal(index, r.g('show', 'origin/master^:docs/INDEX.md'), 'mint leaves INDEX unchanged');
  } finally {
    r.cleanup();
  }
});

test('claim CLI commits the plan file and leaves INDEX unchanged on origin', () => {
  const r = makeCheckout();
  try {
    const bodyFile = join(r.seed, 'body.md');
    writeFileSync(bodyFile, sw('> 🟩 SEED-WRITE: NO\n\n# Smoke plan\n\nbody\n'));
    const out = execFileSync(
      process.execPath,
      [
        CLI,
        'claim',
        '--category',
        'Other',
        '--slug',
        'smoke',
        '--body',
        bodyFile,
        '--blurb',
        'smoke test plan',
      ],
      { cwd: r.seed, encoding: 'utf8' },
    );
    assert.equal(out.trim(), '230', 'CLI prints the claimed id');

    // The plan file and its INDEX bullet must be on origin/master.
    execFileSync('git', ['-C', r.seed, 'fetch', '-q', 'origin', 'master']);
    const tree = execFileSync(
      'git',
      [
        '-C',
        r.seed,
        'ls-tree',
        '-r',
        '--name-only',
        'origin/master',
        '--',
        'docs/superpowers/plans',
      ],
      { encoding: 'utf8' },
    );
    assert.match(tree, /pending-approval\/230-Other-smoke\.md/);
    const index = execFileSync('git', ['-C', r.seed, 'show', 'origin/master:docs/INDEX.md'], {
      encoding: 'utf8',
    });
    assert.equal(index, r.g('show', 'origin/master^:docs/INDEX.md'), 'mint leaves INDEX unchanged');
  } finally {
    r.cleanup();
  }
});

// Plan 5395: an explicit sol body mints with an unmarked basename.
test('claim CLI: a body carrying execModel: sol mints without a lane marker (plan 1362)', () => {
  const r = makeCheckout();
  try {
    const bodyFile = join(r.seed, 'body.md');
    writeFileSync(
      bodyFile,
      [
        '---',
        'execModel: sol',
        '---',
        '',
        sw('> 🟩 SEED-WRITE: NO'),
        '',
        '# Fable plan',
        '',
        'body',
        '',
      ].join('\n'),
    );
    const out = execFileSync(
      process.execPath,
      [
        CLI,
        'claim',
        '--category',
        'Other',
        '--slug',
        'fable-mint',
        '--body',
        bodyFile,
        '--blurb',
        'fable mint test plan',
      ],
      { cwd: r.seed, encoding: 'utf8' },
    );
    assert.equal(out.trim(), '230', 'CLI prints the claimed id (unaffected by the stamp)');

    execFileSync('git', ['-C', r.seed, 'fetch', '-q', 'origin', 'master']);
    const tree = execFileSync(
      'git',
      [
        '-C',
        r.seed,
        'ls-tree',
        '-r',
        '--name-only',
        'origin/master',
        '--',
        'docs/superpowers/plans',
      ],
      { encoding: 'utf8' },
    );
    assert.match(tree, /pending-approval\/230-Other-fable-mint\.md/, 'mint has no lane marker');
    assert.doesNotMatch(
      tree,
      /pending-approval\/230-SOL-Other-fable-mint\.md$/m,
      'no marked duplicate',
    );
    const index = execFileSync('git', ['-C', r.seed, 'show', 'origin/master:docs/INDEX.md'], {
      encoding: 'utf8',
    });
    assert.equal(index, r.g('show', 'origin/master^:docs/INDEX.md'), 'mint leaves INDEX unchanged');
    const body = execFileSync(
      'git',
      [
        '-C',
        r.seed,
        'show',
        'origin/master:docs/superpowers/plans/pending-approval/230-Other-fable-mint.md',
      ],
      { encoding: 'utf8' },
    );
    assert.match(body, /^execModel: sol$/m);
    for (const [category, lane] of [
      ['SOL-Other', 'claude'],
      ['FABLE-Other', 'sol'],
    ]) {
      writeFileSync(
        bodyFile,
        `---\nexecModel: ${lane}\n---\n\n${sw('> 🟩 SEED-WRITE: NO')}\n\n# Conflict\n`,
      );
      const before = execFileSync('git', ['ls-remote', 'origin'], {
        cwd: r.seed,
        encoding: 'utf8',
      });
      const conflict = spawnSync(
        process.execPath,
        [
          CLI,
          'claim',
          '--category',
          category,
          '--slug',
          'conflict',
          '--body',
          bodyFile,
          '--blurb',
          'conflict',
        ],
        { cwd: r.seed, encoding: 'utf8' },
      );
      assert.notEqual(conflict.status, 0, 'conflicting category/body lanes must refuse');
      assert.match(conflict.stderr, new RegExp(`${category}.*${lane}`));
      assert.equal(
        execFileSync('git', ['ls-remote', 'origin'], { cwd: r.seed, encoding: 'utf8' }),
        before,
        'refusal mints nothing',
      );
    }
    for (const [category, lane] of [
      ['SOL-Other', 'sol'],
      ['FABLE-Other', 'claude'],
    ]) {
      writeFileSync(
        bodyFile,
        `---\nexecModel: ${lane}\n---\n\n${sw('> 🟩 SEED-WRITE: NO')}\n\n# Agreement\n`,
      );
      const agreement = spawnSync(
        process.execPath,
        [
          CLI,
          'claim',
          '--category',
          category,
          '--slug',
          `agreement-${lane}`,
          '--body',
          bodyFile,
          '--blurb',
          'agreement',
        ],
        { cwd: r.seed, encoding: 'utf8' },
      );
      assert.equal(agreement.status, 0, agreement.stderr);
      assert.doesNotMatch(agreement.stderr, /supplies execModel frontmatter/);
    }
    // Reuse the explicit-body mint's checkout for legacy-category cases.
    writeFileSync(bodyFile, sw('> 🟩 SEED-WRITE: NO\n\n# Legacy category\n\nbody\n'));
    const result = spawnSync(
      process.execPath,
      [
        CLI,
        'claim',
        '--category',
        'SOL-Other',
        '--slug',
        'legacy-category',
        '--body',
        bodyFile,
        '--blurb',
        'legacy category',
      ],
      { cwd: r.seed, encoding: 'utf8' },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /legacy category SOL-Other.*without a lane marker/);
    execFileSync('git', ['-C', r.seed, 'fetch', '-q', 'origin', 'master']);
    const legacyBody = execFileSync(
      'git',
      [
        '-C',
        r.seed,
        'show',
        'origin/master:docs/superpowers/plans/pending-approval/233-Other-legacy-category.md',
      ],
      { encoding: 'utf8' },
    );
    assert.match(legacyBody, /^execModel: sol$/m);
  } finally {
    r.cleanup();
  }
});

// plan 1561: --category FABLE-DQ bakes the FABLE- segment into the CATEGORY itself
// (the reverse of plan 1362's frontmatter-driven rename above) with a body that
// carries NO leading `---` frontmatter block at all — the exact repro that used to
// abort mid-mint with "exec-model-stamp: internal — ... should be unreachable" and
// roll the attempt back.
test('claim CLI: a frontmatter-less body + a FABLE- category mints cleanly, auto-stamping the canonical execModel: claude (plan 1561 / 4551)', () => {
  const r = makeCheckout();
  try {
    const bodyFile = join(r.seed, 'body.md');
    // Deliberately no leading `---` frontmatter block.
    writeFileSync(bodyFile, sw('> 🟩 SEED-WRITE: NO\n\n# Frontmatter-less FABLE plan\n\nbody\n'));
    const out = execFileSync(
      process.execPath,
      [
        CLI,
        'claim',
        '--category',
        'FABLE-DQ',
        '--slug',
        'no-frontmatter',
        '--body',
        bodyFile,
        '--blurb',
        'frontmatter-less fable mint test plan',
      ],
      { cwd: r.seed, encoding: 'utf8' },
    );
    assert.equal(out.trim(), '230', 'CLI prints the claimed id (mint did not abort/roll back)');

    execFileSync('git', ['-C', r.seed, 'fetch', '-q', 'origin', 'master']);
    const tree = execFileSync(
      'git',
      [
        '-C',
        r.seed,
        'ls-tree',
        '-r',
        '--name-only',
        'origin/master',
        '--',
        'docs/superpowers/plans',
      ],
      { encoding: 'utf8' },
    );
    assert.match(
      tree,
      /pending-approval\/230-DQ-no-frontmatter\.md/,
      'mint lands under the FABLE-DQ category as given, no crash/rollback',
    );
    const body = execFileSync(
      'git',
      [
        '-C',
        r.seed,
        'show',
        'origin/master:docs/superpowers/plans/pending-approval/230-DQ-no-frontmatter.md',
      ],
      { encoding: 'utf8' },
    );
    assert.match(
      body,
      /^execModel: claude$/m,
      'the canonical execModel: claude was auto-stamped into frontmatter',
    );
    assert.match(body, /^summary: /m, 'the summary/stage ensure*Frontmatter stamps still ran');
  } finally {
    r.cleanup();
  }
});

test('claim CLI: a fresh mint body carries `stage: stub` frontmatter + the spec-pass-pending Status note (plan 1292)', () => {
  const r = makeCheckout();
  try {
    const bodyFile = join(r.seed, 'body.md');
    writeFileSync(bodyFile, sw('> 🟩 SEED-WRITE: NO\n\n# Stage plan\n\nbody\n'));
    const out = execFileSync(
      process.execPath,
      [
        CLI,
        'claim',
        '--category',
        'Other',
        '--slug',
        'stage',
        '--body',
        bodyFile,
        '--blurb',
        'stage test plan',
      ],
      { cwd: r.seed, encoding: 'utf8' },
    ).trim();
    assert.equal(out, '230');

    execFileSync('git', ['-C', r.seed, 'fetch', '-q', 'origin', 'master']);
    const planFile = execFileSync(
      'git',
      [
        '-C',
        r.seed,
        'show',
        'origin/master:docs/superpowers/plans/pending-approval/230-Other-stage.md',
      ],
      { encoding: 'utf8' },
    );
    assert.equal(readFrontmatterKey(planFile, 'stage'), 'stub', 'fresh mint carries stage: stub');
    // Same frontmatter block also carries the back-filled summary (no duplicate `---` blocks).
    assert.equal(readFrontmatterSummary(planFile), 'stage test plan');
    assert.equal((planFile.match(/^---$/gm) || []).length, 2, 'a single frontmatter block');
    assert.match(
      planFile,
      /\*\*Status:\*\* 📋 STUB — opened \d{4}-\d{2}-\d{2}\. <!-- spec-pass pending -->/,
      'the Status line carries the spec-pass-pending note',
    );
  } finally {
    r.cleanup();
  }
});

test('claim is idempotent on a re-claim of an identical plan (plan 882): returns the existing id, no second file', () => {
  const r = makeCheckout();
  try {
    const bodyFile = join(r.seed, 'body.md');
    // Explicit Status line ⇒ ensureReadyStatusLine is a no-op ⇒ planBody is
    // date-independent, so both claims compare byte-identical.
    writeFileSync(
      bodyFile,
      sw(
        '> 🟩 SEED-WRITE: NO\n\n**Status:** 📋 STUB — opened 2026-01-01.\n\n# Idem plan\n\nbody\n',
      ),
    );
    const run = () =>
      execFileSync(
        process.execPath,
        [
          CLI,
          'claim',
          '--category',
          'Other',
          '--slug',
          'idem',
          '--body',
          bodyFile,
          '--blurb',
          'idem plan',
        ],
        { cwd: r.seed, encoding: 'utf8' },
      ).trim();
    assert.equal(run(), '230', 'first claim allocates 230');
    assert.equal(run(), '230', 're-claim returns the SAME id (idempotent), not a bumped 231');

    execFileSync('git', ['-C', r.seed, 'fetch', '-q', 'origin', 'master']);
    const tree = execFileSync(
      'git',
      [
        '-C',
        r.seed,
        'ls-tree',
        '-r',
        '--name-only',
        'origin/master',
        '--',
        'docs/superpowers/plans',
      ],
      { encoding: 'utf8' },
    );
    assert.equal(
      (tree.match(/-Other-idem\.md/g) || []).length,
      1,
      'exactly one idem plan file — no duplicate',
    );
    assert.doesNotMatch(tree, /(?:^|\/)231-/m, 'no 231 was minted by the re-claim');
  } finally {
    r.cleanup();
  }
});

test('claim idempotent re-claim of a 4-DIGIT plan returns its FULL id, not a 3-char slice (plan 1002)', () => {
  const r = makeCheckout();
  try {
    // Bump the next id past 999 so the first claim allocates a 4-digit id (plan 1000+).
    writeFileSync(join(r.seed, 'docs/superpowers/plans/archive/999-Other-filler.md'), '# filler\n');
    r.g('add', '-A');
    r.g('commit', '-qm', 'seed 999');
    r.g('push', '-q', 'origin', 'master');

    const bodyFile = join(r.seed, 'body.md');
    writeFileSync(
      bodyFile,
      sw(
        '> 🟩 SEED-WRITE: NO\n\n**Status:** 📋 STUB — opened 2026-01-01.\n\n# Idem4 plan\n\nbody\n',
      ),
    );
    const run = () =>
      execFileSync(
        process.execPath,
        [
          CLI,
          'claim',
          '--category',
          'Infra',
          '--slug',
          'idem4',
          '--body',
          bodyFile,
          '--blurb',
          'idem4 plan',
        ],
        { cwd: r.seed, encoding: 'utf8' },
      ).trim();
    assert.equal(run(), '1000', 'first claim allocates the 4-digit id 1000');
    // Idempotent re-claim returns the EXISTING id. Under the old `.slice(0, 3)` this
    // returned "100" (wrong plan); the dup-guard must report the full "1000".
    assert.equal(run(), '1000', 're-claim of a 4-digit dup returns 1000, not the sliced "100"');
  } finally {
    r.cleanup();
  }
});

test('claim idempotent re-claim is CRLF-immune (plan 882): a CRLF --body still matches the LF blob', () => {
  const r = makeCheckout();
  try {
    const bodyFile = join(r.seed, 'body-crlf.md');
    // CRLF body — git stores the blob as LF (autocrlf), so the re-claim's planBody
    // (read back as CRLF) must be line-ending-normalized to match git show's LF blob.
    // Without the norm() in preflightSlugGuard this re-claim would hard-fail "DIFFERENT
    // content" and exit non-zero (execFileSync would throw) instead of returning 230.
    writeFileSync(
      bodyFile,
      sw(
        '> 🟩 SEED-WRITE: NO\r\n\r\n**Status:** 📋 STUB — opened 2026-01-01.\r\n\r\n# CRLF plan\r\n\r\nbody\r\n',
      ),
    );
    const run = () =>
      execFileSync(
        process.execPath,
        [
          CLI,
          'claim',
          '--category',
          'Other',
          '--slug',
          'crlf',
          '--body',
          bodyFile,
          '--blurb',
          'crlf plan',
        ],
        { cwd: r.seed, encoding: 'utf8' },
      ).trim();
    assert.equal(run(), '230', 'first claim allocates 230');
    assert.equal(
      run(),
      '230',
      're-claim with the same CRLF body returns the SAME id (CRLF-immune)',
    );
  } finally {
    r.cleanup();
  }
});

test('claim hard-fails on the same slug with DIFFERENT content (plan 882) — no duplicate, no bump', () => {
  const r = makeCheckout();
  try {
    const a = join(r.seed, 'a.md');
    const b = join(r.seed, 'b.md');
    writeFileSync(
      a,
      sw(
        '> 🟩 SEED-WRITE: NO\n\n**Status:** 📋 STUB — opened 2026-01-01.\n\n# Version A\n\nalpha\n',
      ),
    );
    writeFileSync(
      b,
      sw(
        '> 🟩 SEED-WRITE: NO\n\n**Status:** 📋 STUB — opened 2026-01-01.\n\n# Version B\n\nbeta\n',
      ),
    );
    const claim = (body) =>
      execFileSync(
        process.execPath,
        [
          CLI,
          'claim',
          '--category',
          'Other',
          '--slug',
          'collide',
          '--body',
          body,
          '--blurb',
          'collide plan',
        ],
        { cwd: r.seed, encoding: 'utf8' },
      );
    assert.equal(claim(a).trim(), '230', 'first claim allocates 230');
    assert.throws(
      () => claim(b),
      (e) =>
        /already exists as 230[\s\S]*DIFFERENT content/.test(`${e.stderr || ''}${e.message || ''}`),
      'a same-slug different-content claim is rejected',
    );

    execFileSync('git', ['-C', r.seed, 'fetch', '-q', 'origin', 'master']);
    const tree = execFileSync(
      'git',
      [
        '-C',
        r.seed,
        'ls-tree',
        '-r',
        '--name-only',
        'origin/master',
        '--',
        'docs/superpowers/plans',
      ],
      { encoding: 'utf8' },
    );
    assert.equal(
      (tree.match(/-Other-collide\.md/g) || []).length,
      1,
      'no second collide file authored',
    );
    assert.doesNotMatch(tree, /(?:^|\/)231-/m, 'no 231 was minted by the rejected claim');
  } finally {
    r.cleanup();
  }
});

// CLI-level (acceptance criterion, plan 3999): exits non-zero, prints the fix, and — because
// the priority gate in doClaim runs BEFORE allocatePlanId is ever called — reserves NO id:
// origin's max stays 229, so the very next mint still claims 230.
test('claim CLI: priority: high with no priorityBy exits non-zero, prints the fix, and reserves NO id (plan 3999)', () => {
  const r = makeCheckout();
  try {
    const bodyFile = join(r.seed, 'body.md');
    writeFileSync(
      bodyFile,
      sw('---\npriority: high\n---\n\n> 🟩 SEED-WRITE: NO\n\n# Unbacked high\n\nbody\n'),
    );
    const res = spawnSync(
      process.execPath,
      [
        CLI,
        'claim',
        '--category',
        'Other',
        '--slug',
        'unbacked-high',
        '--body',
        bodyFile,
        '--blurb',
        'a blurb',
      ],
      { cwd: r.seed, encoding: 'utf8' },
    );
    assert.notEqual(res.status, 0, `expected non-zero\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(`${res.stderr}${res.stdout}`, /refusing to mint with priority: high/);

    // No id reserved: origin's max plan id is still 229, so the next claim still gets 230.
    const bodyFile2 = join(r.seed, 'body2.md');
    writeFileSync(bodyFile2, sw('> 🟩 SEED-WRITE: NO\n\n# After refusal\n\nbody\n'));
    const out = execFileSync(
      process.execPath,
      [
        CLI,
        'claim',
        '--category',
        'Other',
        '--slug',
        'after-refusal',
        '--body',
        bodyFile2,
        '--blurb',
        'a blurb',
      ],
      { cwd: r.seed, encoding: 'utf8' },
    ).trim();
    assert.equal(out, '230', 'the refused claim reserved no id — 230 is still free');
  } finally {
    r.cleanup();
  }
});

// review fix round 1 (key 8116d5): the regression pin for the gate's NEW seam. Before this fix
// the priority check ran inside buildClaimOps — BEFORE preflightSlugGuard's idempotent
// short-circuit — so a re-claim of an EXISTING plan already carrying a bare `priority: high` (the
// grandfathered-corpus shape, predating this plan's `priorityBy:` requirement — e.g. one of the
// ten plans BARE_HIGH_GRANDFATHERED_2026_09_13 names) would have been wrongly refused instead of
// returning the existing id, exactly like the evidence-floor gate's own R5 bug.
test('claim CLI: a re-claim of an ALREADY-FILED bare-`priority: high` plan is a clean idempotent no-op, not a refusal (plan 3999 review fix round 1, key 8116d5)', () => {
  const r = makeCheckout();
  try {
    const bodyFile = join(r.seed, 'bare-high-reclaim.md');
    writeFileSync(bodyFile, sw('> 🟩 SEED-WRITE: NO\n\n# T\n\nbody\n'));
    const rest = [
      '--category',
      'Coord',
      '--slug',
      'bare-high-reclaim',
      '--body',
      bodyFile,
      '--blurb',
      'b',
    ];
    // First mint normally — the body carries no priority stamp at all, so the gate never fires.
    const id = claimVia(r.seed, [], rest).trim();
    // Simulate the pre-fix shape, already on origin, that the grandfathered corpus is in: the SETTLED
    // body (the exact bytes next-plan-id itself just wrote) with a bare `priority: high` hand-
    // added directly on origin, bypassing the CLI entirely — exactly like the ten corpus plans
    // this feature grandfathers, all of which predate the `priorityBy:` requirement.
    execFileSync('git', ['-C', r.seed, 'fetch', '-q', 'origin', 'master']);
    const relPath = `docs/superpowers/plans/pending-approval/${id}-Coord-bare-high-reclaim.md`;
    const settled = execFileSync('git', ['-C', r.seed, 'show', `origin/master:${relPath}`], {
      encoding: 'utf8',
    });
    const withBareHigh = upsertFrontmatterKey(settled, 'priority', 'high');
    landFileContent(r.remote, relPath, withBareHigh);

    // A local re-claim carrying the IDENTICAL settled-plus-stamp body must see the SAME content
    // already on origin and return the SAME id — never re-enter the priority gate for a plan
    // that already exists.
    writeFileSync(bodyFile, withBareHigh);
    assert.equal(
      claimVia(r.seed, [], rest).trim(),
      id,
      'a re-claim of an existing bare priority: high plan must return the SAME id, not throw',
    );
  } finally {
    r.cleanup();
  }
});

test('claim CLI persists --blurb as summary: frontmatter in the written plan body (plan 959)', () => {
  const r = makeCheckout();
  try {
    const bodyFile = join(r.seed, 'body.md');
    writeFileSync(bodyFile, sw('> 🟩 SEED-WRITE: NO\n\n# Summary plan\n\nbody\n'));
    // A blurb with the hazard characters that routinely appear in real blurbs.
    const blurb = "**[Infra]** persist X: don't drop it → `ready/z.md`";
    const out = execFileSync(
      process.execPath,
      [
        CLI,
        'claim',
        '--category',
        'Other',
        '--slug',
        'summary',
        '--body',
        bodyFile,
        '--blurb',
        blurb,
      ],
      { cwd: r.seed, encoding: 'utf8' },
    ).trim();
    assert.equal(out, '230', 'CLI prints the claimed id');

    execFileSync('git', ['-C', r.seed, 'fetch', '-q', 'origin', 'master']);
    const planFile = execFileSync(
      'git',
      [
        '-C',
        r.seed,
        'show',
        'origin/master:docs/superpowers/plans/pending-approval/230-Other-summary.md',
      ],
      { encoding: 'utf8' },
    );
    // The written plan body carries a `summary:` frontmatter equal to the blurb,
    // and build-index reads it back verbatim — so no later regen degrades to H1.
    assert.equal(
      readFrontmatterSummary(planFile),
      blurb,
      'the minted plan body carries the blurb as summary: frontmatter',
    );
  } finally {
    r.cleanup();
  }
});

// Review fix round 2 (4071, finding 65b196): main() must resolve coord.config.json's
// mutationBanner.flag BEFORE parseFlags can run (to build the accepted --value flag list), i.e.
// before flags — and therefore buildClaimOps/doClaim — even exist. That read used to be a bare
// loadCoordConfig(mainDir) call sitting on top of buildClaimOps' own load: TWO reads for one CLI
// invocation, the exact cross-read hazard the test above closed one call frame further in. The
// fix threads main()'s own already-resolved snapshot down through doClaim into buildClaimOps via
// the new `config` parameter on both. This test stands in for main(): it resolves a config
// snapshot the way main() now does (a single external load, never touching the `_loadConfig`
// counting seam itself, exactly like main()'s ONE call to it) and hands it to doClaim, then
// asserts doClaim/buildClaimOps add ZERO further coord.config.json reads of their own — proving
// the whole CLI path (main()'s one load + doClaim's reuse) is a single read end to end, not two.
test('claim: doClaim/buildClaimOps add no further coord.config.json reads when handed an external config snapshot, the way main() now supplies one (plan 4071 review round 2)', async () => {
  const r = makeCheckout();
  try {
    writeVetappCategoryConfig(r.seed);
    const bodyFile = join(r.seed, 'external-config-claim.md');
    writeFileSync(bodyFile, sw('> 🟩 SEED-WRITE: NO\n\n# T\n\nbody\n'));
    const mainsOwnSnapshot = loadCoordConfig(r.seed);
    _resetLoadConfigCallCount();
    // Deliberately the DEFAULT (pending-approval/) mintFolder, not --ready: this test is only
    // about the config-read count, and pending-approval/ skips the ready-only spec-pass/evidence/
    // cost-forecast gates that would otherwise need their own fixture setup unrelated to the fix.
    const { id } = await doClaim(
      r.seed,
      {
        category: 'Infra',
        slug: 'external-config-claim',
        body: bodyFile,
        blurb: 'b',
      },
      mainsOwnSnapshot,
    );
    assert.ok(id, 'the claim must still succeed when driven off an externally-supplied config');
    assert.equal(
      _getLoadConfigCallCount(),
      0,
      'doClaim and buildClaimOps must add ZERO coord.config.json reads of their own when the ' +
        "caller (main(), in production) already handed down a snapshot — main()'s own single " +
        'load is the only read for the whole invocation',
    );
  } finally {
    r.cleanup();
  }
});

test('claim --ready F5: NOT gated — a NON-latent evidence class (observed-wave) on a gated category proceeds normally', () => {
  const r = makeCheckout();
  try {
    const bodyFile = join(r.seed, 'nonlatent-ui.md');
    writeFileSync(
      bodyFile,
      sw(
        '---\nspecReview: exempt-mechanical\n---\n\n> 🟩 SEED-WRITE: NO\n> 💰 **Cost forecast:** $0\n\n# T\n\nbody\n',
      ),
    );
    const id = claimVia(
      r.seed,
      ['--ready'],
      [
        '--category',
        'UI',
        '--slug',
        'nonlatent-ui',
        '--body',
        bodyFile,
        '--blurb',
        'b',
        '--evidence',
        'observed-wave',
      ],
    ).trim();
    execFileSync('git', ['-C', r.seed, 'fetch', '-q', 'origin', 'master']);
    const planFile = execFileSync(
      'git',
      // Plan 3656: an exempt-mechanical ready mint stamps whatever lane the toggle
      // names, so the basename marker (if any) is derived, not pinned.
      [
        '-C',
        r.seed,
        'show',
        `origin/master:docs/superpowers/plans/ready/${id}-${DEFAULT_SEG}UI-nonlatent-ui.md`,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(readFrontmatterKey(planFile, 'evidence'), 'observed-wave');
  } finally {
    r.cleanup();
  }
});

test('claim --ready R5: a re-claim of an ALREADY-FILED evidence: latent plan is a clean idempotent no-op, not a refusal', () => {
  const r = makeCheckout();
  try {
    writeVetappEvidenceGateConfig(r.seed);
    const bodyFile = join(r.seed, 'latent-reclaim.md');
    writeFileSync(bodyFile, sw('> 🟩 SEED-WRITE: NO\n\n# T\n\nbody\n'));
    const rest = [
      '--category',
      'DQ',
      '--slug',
      'latent-reclaim',
      '--body',
      bodyFile,
      '--blurb',
      'b',
      '--evidence',
      'latent',
    ];
    // First mint into the default pending-approval/ (ungated) so the plan genuinely exists on
    // origin with evidence: latent already stamped.
    const id = claimVia(r.seed, [], rest).trim();
    // Re-claim the IDENTICAL category+slug+body, this time asking for --ready. Before R5, the
    // evidence-floor check ran BEFORE preflightSlugGuard's idempotent short-circuit and refused
    // this outright even though nothing new is being minted (the plan never actually re-enters
    // ready/ on the idempotent path — see the bannerless-reclaim precedent above). After R5, the
    // idempotent short-circuit fires first and this must return the SAME id, not throw.
    assert.equal(
      claimVia(r.seed, ['--ready'], rest).trim(),
      id,
      'a --ready re-claim of an existing evidence: latent plan must return the SAME id, not throw',
    );
  } finally {
    r.cleanup();
  }
});

// Canonicalize a fresh checkout's INDEX so it carries build-index's generated sentinels
// (the baseline a real repo always has), commit + push it. Returns once indexIsCurrent.
function canonicalizeIndex(r) {
  const indexPath = join(r.seed, 'docs', 'INDEX.md');
  writeFileSync(indexPath, regenerateIndex(r.seed)); // inserts the sentinels (first pass)
  writeFileSync(indexPath, regenerateIndex(r.seed)); // settle (idempotent once present)
  r.g('add', '-A');
  r.g('commit', '-qm', 'canonicalize index');
  r.g('push', '-q', 'origin', 'master');
}

test('claim preserves the body summary without writing INDEX; SPECS check stays clean (plan 990 regression — the 987/988 drift that stalled the 972 land)', () => {
  const r = makeCheckout();
  try {
    canonicalizeIndex(r);
    assert.equal(indexIsCurrent(r.seed), true, 'baseline INDEX is canonical');

    // The 987/988 shape: a RICH author summary in the body + a SHORTER, DIFFERENT --blurb.
    const bodyFile = join(r.seed, 'rich.md');
    const richSummary =
      'A deliberately rich author summary: longer than the blurb, with an arrow → and `backticks`.';
    writeFileSync(
      bodyFile,
      `---\nsummary: '${richSummary.replace(/'/g, "''")}'\n---\n\n` +
        sw(
          '> 🟩 SEED-WRITE: NO\n\n**Status:** 📋 STUB — opened 2026-01-01.\n\n# Rich plan\n\nbody\n',
        ),
    );
    const out = execFileSync(
      process.execPath,
      [
        CLI,
        'claim',
        '--category',
        'Other',
        '--slug',
        'rich',
        '--body',
        bodyFile,
        '--blurb',
        'short blurb',
      ],
      { cwd: r.seed, encoding: 'utf8' },
    ).trim();
    assert.equal(out, '230', 'CLI prints the claimed id');

    execFileSync('git', ['-C', r.seed, 'fetch', '-q', 'origin', 'master']);
    const index = execFileSync('git', ['-C', r.seed, 'show', 'origin/master:docs/INDEX.md'], {
      encoding: 'utf8',
    });
    assert.equal(index, r.g('show', 'origin/master^:docs/INDEX.md'), 'mint leaves INDEX unchanged');

    // The exact gap that stalled the 972 land: build-index --check is clean right after the mint.
    const plan = r.g(
      'show',
      'origin/master:docs/superpowers/plans/pending-approval/230-Other-rich.md',
    );
    assert.match(plan, /A deliberately rich author summary/);
    assert.doesNotMatch(plan, /short blurb/);
    assert.equal(
      indexIsCurrent(r.seed),
      true,
      'no blurb-vs-summary drift — build-index --check is clean immediately after the mint',
    );
  } finally {
    r.cleanup();
  }
});

test('claim back-fills summary from --blurb without writing INDEX; SPECS check stays clean (plan 990 — 959 path preserved)', () => {
  const r = makeCheckout();
  try {
    canonicalizeIndex(r);

    const bodyFile = join(r.seed, 'plain.md');
    writeFileSync(bodyFile, sw('> 🟩 SEED-WRITE: NO\n\n# Plain plan\n\nbody\n'));
    const out = execFileSync(
      process.execPath,
      [
        CLI,
        'claim',
        '--category',
        'Other',
        '--slug',
        'plain',
        '--body',
        bodyFile,
        '--blurb',
        'the only summary source',
      ],
      { cwd: r.seed, encoding: 'utf8' },
    ).trim();
    assert.equal(out, '230');

    execFileSync('git', ['-C', r.seed, 'fetch', '-q', 'origin', 'master']);
    const index = execFileSync('git', ['-C', r.seed, 'show', 'origin/master:docs/INDEX.md'], {
      encoding: 'utf8',
    });
    assert.equal(index, r.g('show', 'origin/master^:docs/INDEX.md'), 'mint leaves INDEX unchanged');
    assert.equal(indexIsCurrent(r.seed), true, 'the 959 back-fill path is also drift-free');
    assert.match(
      r.g('show', 'origin/master:docs/superpowers/plans/pending-approval/230-Other-plain.md'),
      /^summary: .*the only summary source/m,
    );
  } finally {
    r.cleanup();
  }
});

// Enable the seed lane in a fresh checkout so readSeedMarker reads the body banner (the
// config-less makeCheckout has seedLane=false → marker is forced 🟩, which can't exercise 🟥).
function makeSeedLaneCheckout() {
  const r = makeCheckout();
  writeFileSync(
    join(r.seed, 'coord.config.json'),
    JSON.stringify({ seedLaneFile: 'backend/src/data/seed-records.json', handoffLayout: 'single' }),
  );
  r.g('add', '-A');
  r.g('commit', '-qm', 'enable seed lane');
  r.g('push', '-q', 'origin', 'master');
  return r;
}

test('claim: a 🟥 SEED-WRITE body is preserved without writing INDEX (marker from the banner, NOT --seed-write); flag/banner disagreement WARNs; build-index --check clean (plan 990)', () => {
  const r = makeSeedLaneCheckout();
  try {
    canonicalizeIndex(r);
    assert.equal(indexIsCurrent(r.seed), true, 'baseline INDEX is canonical');

    const bodyFile = join(r.seed, 'seedy.md');
    writeFileSync(
      bodyFile,
      "---\nsummary: 'A seed-writing plan'\n---\n\n" +
        sw('> 🟥 **SEED-WRITE: YES** — touches the seed.\n\n') +
        '**Status:** 📋 STUB — opened 2026-01-01.\n\n# Seed plan\n\nbody\n',
    );
    // Pass --seed-write no ON PURPOSE: the flag must NOT override the 🟥 body banner, and the
    // disagreement must WARN (loud) instead of silently downgrading the marker to 🟩.
    const res = spawnSync(
      process.execPath,
      [
        CLI,
        'claim',
        '--category',
        'Other',
        '--slug',
        'seedy',
        '--body',
        bodyFile,
        '--seed-write',
        'no',
      ],
      { cwd: r.seed, encoding: 'utf8' },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim(), '230', 'stdout is the bare id (messages go to stderr)');
    assert.match(
      res.stderr,
      /--seed-write no disagrees with the body SEED-WRITE/,
      'the flag/banner disagreement is WARNed at mint time, not silent',
    );

    execFileSync('git', ['-C', r.seed, 'fetch', '-q', 'origin', 'master']);
    const index = execFileSync('git', ['-C', r.seed, 'show', 'origin/master:docs/INDEX.md'], {
      encoding: 'utf8',
    });
    assert.equal(index, r.g('show', 'origin/master^:docs/INDEX.md'), 'mint leaves INDEX unchanged');
    assert.equal(indexIsCurrent(r.seed), true, 'no drift — build-index --check is clean');
    assert.ok(
      r
        .g('show', 'origin/master:docs/superpowers/plans/pending-approval/230-Other-seedy.md')
        .includes(sw('🟥 **SEED-WRITE: YES**')),
    );
  } finally {
    r.cleanup();
  }
});

test('claim: a configured mutationBanner.flag (e.g. --data-write) is accepted by parseFlags — never "unknown flag" — and --seed-write still works too (plan 3961 review fix FIX 1)', () => {
  const r = makeMutationBannerFlagCheckout('--data-write');
  try {
    const bodyFile = join(r.seed, 'databody.md');
    writeFileSync(
      bodyFile,
      "---\nsummary: 'A configured-flag plan'\n---\n\n" +
        sw('> 🟥 **SEED-WRITE: YES** — touches the seed.\n\n') +
        '**Status:** 📋 STUB — opened 2026-01-01.\n\n# Plan\n\nbody\n',
    );
    // The CONFIGURED flag name, disagreeing with the body banner on purpose — must WARN under
    // its OWN name, not throw "unknown flag".
    const res1 = spawnSync(
      process.execPath,
      [
        CLI,
        'claim',
        '--category',
        'Other',
        '--slug',
        'databody',
        '--body',
        bodyFile,
        '--data-write',
        'no',
      ],
      { cwd: r.seed, encoding: 'utf8' },
    );
    assert.equal(res1.status, 0, res1.stderr);
    assert.match(
      res1.stderr,
      /--data-write no disagrees with the body SEED-WRITE/,
      'the configured flag name is accepted and named in the WARN, not rejected as unknown',
    );

    // The DEFAULT `--seed-write` flag must ALSO still work on this same (non-default-configured)
    // repo — accepted in addition to the configured flag, never instead of it.
    const bodyFile2 = join(r.seed, 'databody2.md');
    writeFileSync(
      bodyFile2,
      "---\nsummary: 'A second configured-flag plan'\n---\n\n" +
        sw('> 🟩 **SEED-WRITE: NO** — no seed touch.\n\n') +
        '**Status:** 📋 STUB — opened 2026-01-01.\n\n# Plan\n\nbody\n',
    );
    const res2 = spawnSync(
      process.execPath,
      [
        CLI,
        'claim',
        '--category',
        'Other',
        '--slug',
        'databody2',
        '--body',
        bodyFile2,
        '--seed-write',
        'yes',
      ],
      { cwd: r.seed, encoding: 'utf8' },
    );
    assert.equal(res2.status, 0, res2.stderr);
    assert.match(
      res2.stderr,
      /--seed-write yes disagrees with the body SEED-WRITE/,
      '--seed-write is still accepted (and still WARNs on disagreement) even though this repo configures a different flag',
    );
  } finally {
    r.cleanup();
  }
});

// ── Plan 2973 fix round: `claim --ready` is a FOURTH ready/-entry point cloudExecUnstampedWarning
// ── (build-index-lib.mjs) needs wiring into — it mints DIRECTLY into ready/, so an unstamped
// ── plan minted here would otherwise land cloud-invisible with nothing said. WARN only: the
// ── mint must still succeed either way.

test('claim --ready: a mint with no cloudExec: key WARNs to stderr, and the mint STILL SUCCEEDS', () => {
  const r = makeCheckout();
  try {
    const bodyFile = join(r.seed, 'body.md');
    writeFileSync(
      bodyFile,
      sw(
        '---\nspecReview: exempt-mechanical\n---\n\n> 🟩 SEED-WRITE: NO\n> 💰 **Cost forecast:** $0 — no LLM spend.\n\n# Release plan\n\nbody\n',
      ),
    );
    const res = spawnSync(
      process.execPath,
      [
        CLI,
        'claim',
        '--ready',
        '--category',
        'Other',
        '--slug',
        'no-cloudexec',
        '--body',
        bodyFile,
        '--blurb',
        'no cloudExec stamp',
      ],
      { cwd: r.seed, encoding: 'utf8' },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout.trim(), /^\d+$/, 'stdout is still the bare id — the mint succeeded');
    const mintedId = res.stdout.trim();
    assert.match(
      res.stderr,
      /next-plan-id: WARN — .*has no cloudExec: frontmatter key/,
      'the missing stamp is warned, prefixed for this tool',
    );
    assert.match(res.stderr, /stamp-cloud-exec\.mjs/, 'names the remediation command');
    // FIX ROUND 2 (round-1 bug): the warn used to run BEFORE the id was allocated, so its
    // remediation command always named the placeholder id "000" — a plan that never exists.
    // Assert it now names the REAL minted id instead.
    assert.notEqual(mintedId, '000', 'sanity: the real minted id is never the placeholder "000"');
    assert.match(
      res.stderr,
      new RegExp(`stamp-cloud-exec\\.mjs ${mintedId} true `),
      'the remediation command names the REAL minted id, not the placeholder "000"',
    );
    assert.doesNotMatch(
      res.stderr,
      /stamp-cloud-exec\.mjs 000 /,
      'must never name the placeholder id "000" — that plan never exists',
    );
  } finally {
    r.cleanup();
  }
});

test('claim --ready: a body carrying cloudExec: false mints SILENTLY (no cloudExec WARN)', () => {
  const r = makeCheckout();
  try {
    const bodyFile = join(r.seed, 'body.md');
    writeFileSync(
      bodyFile,
      sw(
        '---\nspecReview: exempt-mechanical\ncloudExec: false\n---\n\n> 🟩 SEED-WRITE: NO\n> 💰 **Cost forecast:** $0 — no LLM spend.\n\n# Release plan\n\nbody\n',
      ),
    );
    const res = spawnSync(
      process.execPath,
      [
        CLI,
        'claim',
        '--ready',
        '--category',
        'Other',
        '--slug',
        'cloudexec-false',
        '--body',
        bodyFile,
        '--blurb',
        'cloudExec false',
      ],
      { cwd: r.seed, encoding: 'utf8' },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.doesNotMatch(
      res.stderr,
      /cloudExec/,
      'a deliberate cloudExec: false stamp draws no warning',
    );
  } finally {
    r.cleanup();
  }
});

// plan 1260: a --ready mint lands directly in ready/, where the drain reads it and
// lint-plan-cost-forecast gates repo-wide — so a bannerless --ready mint must be refused
// at mint time (with the shared help), not discovered as a push-blocker by the next pusher.
// A default (pending-approval/) mint of the SAME bannerless body is fine (the drain never reads it).
test('claim --ready refuses a bannerless body; the same body mints fine into pending-approval/ (plan 1260)', () => {
  const r = makeCheckout();
  try {
    const bodyFile = join(r.seed, 'nobanner.md');
    writeFileSync(bodyFile, sw('> 🟩 SEED-WRITE: NO\n\n# No-banner plan\n\nbody\n'));
    const claim = (extraArgs) =>
      execFileSync(
        process.execPath,
        [
          CLI,
          'claim',
          ...extraArgs,
          '--category',
          'Other',
          '--slug',
          'nobanner',
          '--body',
          bodyFile,
          '--blurb',
          'no banner',
        ],
        { cwd: r.seed, encoding: 'utf8' },
      );
    // --ready is refused, naming the missing banner + showing an example.
    assert.throws(
      () => claim(['--ready']),
      (e) => {
        const out = `${e.stderr || ''}${e.message || ''}`;
        return (
          /parseable 💰 Cost forecast banner/.test(out) &&
          /Cost forecast:\*\* Cash \$0 · Claude \$0/.test(out)
        );
      },
      'a bannerless --ready mint must be refused with the shared help',
    );
    // Nothing landed in ready/ on origin.
    execFileSync('git', ['-C', r.seed, 'fetch', '-q', 'origin', 'master']);
    const tree = execFileSync(
      'git',
      [
        '-C',
        r.seed,
        'ls-tree',
        '-r',
        '--name-only',
        'origin/master',
        '--',
        'docs/superpowers/plans',
      ],
      { encoding: 'utf8' },
    );
    assert.doesNotMatch(
      tree,
      /ready\/\d+-Other-nobanner\.md/,
      'bannerless plan must NOT reach ready/',
    );
    // The default (pending-approval/) mint of the same body succeeds — the drain never reads pending-approval/.
    assert.equal(
      claim([]).trim(),
      '230',
      'a default pending-approval/ mint of the bannerless body is fine',
    );
    // plan 1260 (review finding 2): a --ready RE-CLAIM of the now-existing bannerless plan must
    // be the idempotent no-op it always was (returns the existing id, WARNs --ready had no
    // effect) — NOT a hard banner throw. The gate runs AFTER doClaim's idempotent short-circuit,
    // so a re-claim that never actually enters ready/ is not gated.
    assert.equal(
      claim(['--ready']).trim(),
      '230',
      'a --ready re-claim of an existing bannerless plan is an idempotent no-op, not a throw',
    );
  } finally {
    r.cleanup();
  }
});

// Delete every non-archive plan file AND its INDEX bullet on origin — the c8c55d9e704 shape.
function rollBackMints(remote, ids) {
  const sib = mkdtempSync(join(tmpdir(), 'nextid-rollback-'));
  const g = (...a) => execFileSync('git', ['-C', sib, ...a], { encoding: 'utf8' });
  execFileSync('git', ['clone', '-q', '-b', 'master', remote, sib]);
  g('config', 'user.email', 'r@r.r');
  g('config', 'user.name', 'R');
  const files = g('ls-files', 'docs/superpowers/plans').split('\n').filter(Boolean);
  for (const f of files) if (ids.some((id) => f.includes(`/${id}-`))) g('rm', '-q', f);
  const indexPath = join(sib, 'docs', 'INDEX.md');
  const kept = readFileSync(indexPath, 'utf8')
    .split('\n')
    .filter((l) => !ids.some((id) => l.includes(`${id}-`)));
  writeFileSync(indexPath, kept.join('\n'));
  g('add', '-A');
  g('commit', '-qm', 'rollback (the stale-index shape)');
  g('push', '-q', 'origin', 'HEAD:master');
  rmSync(sib, { recursive: true, force: true });
}

test('plan 4237 T4: with the two highest plan files deleted from the tree, the next mint stays ABOVE the floor', async () => {
  const r = makeCheckout(); // origin max id = 229 → next 230
  try {
    const claim = async (slug) => {
      const bodyFile = join(r.seed, `body-${slug}.md`);
      writeFileSync(bodyFile, sw(`> 🟩 SEED-WRITE: NO\n\n# ${slug}\n\nbody\n`));
      return allocatePlanId(
        buildClaimOps(r.seed, { category: 'Infra', slug, body: bodyFile, blurb: slug }),
      );
    };
    assert.equal((await claim('first')).id, '230');
    assert.equal((await claim('second')).id, '231');
    assert.equal(readPlanIdFloor(r.seed).floor, 231, 'each mint raised the floor to its id');
    rollBackMints(r.remote, ['230', '231']);
    // the tree alone would now answer 230 again — the floor must win
    assert.equal(nextIdFromRepo(r.seed), '230', 'control: the tree scan has forgotten both');
    assert.equal(nextIdWithFloor(r.seed), '232');
    assert.equal((await claim('third')).id, '232', 'no id is ever re-issued');
    assert.equal(readPlanIdFloor(r.seed).floor, 232);
  } finally {
    r.cleanup();
  }
});
