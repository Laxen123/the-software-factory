// The exported record checks are also called by board-write-gate. Path and
// attribution checks run through the CLI in a self-contained fixture repository.
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { findStageFolderViolations, findInheritedPremisesViolations } from './lint-plan-index.mjs';
import { makeIsolatedRepo } from '../test-helpers/isolated-plan-repo.mjs';

// ── findInheritedPremisesViolations (plan 3943) ────────────────────────────
// Pure core, same in/out shape as findStageFolderViolations above: a `program:` child in
// ready/ must carry a `## Inherited premises` section. Folded into this file rather than a
// new one — it is a second pure check on the SAME module, which is the repo's default.

const PROGRAM_CHILD = [
  '---',
  'stage: specced',
  'program: 3796-meaning-census',
  '---',
  '',
  '# X',
  '',
];

test('findInheritedPremisesViolations: flags a program child in ready/ with no section', () => {
  const v = findInheritedPremisesViolations([
    {
      path: 'docs/superpowers/plans/ready/500-Pipe-bite.md',
      content: PROGRAM_CHILD.join('\n'),
    },
  ]);
  assert.equal(v.length, 1);
  assert.match(v[0], /500-Pipe-bite\.md/);
  assert.match(v[0], /Inherited premises/);
});

test('findInheritedPremisesViolations: the section satisfies it (heading anywhere in the body)', () => {
  const content = [
    ...PROGRAM_CHILD,
    '## Inherited premises',
    '',
    '- phase_judges runs before phase_apply (thin/lib_thin_run.py:17917 / :17961).',
    '',
  ].join('\n');
  assert.deepEqual(
    findInheritedPremisesViolations([
      { path: 'docs/superpowers/plans/ready/500-Pipe-bite.md', content },
    ]),
    [],
  );
});

test('findInheritedPremisesViolations: a heading whose case/spacing differs still counts', () => {
  for (const heading of ['##   Inherited premises', '## INHERITED PREMISES (from 3796)']) {
    assert.deepEqual(
      findInheritedPremisesViolations([
        {
          path: 'docs/superpowers/plans/ready/500-Pipe-bite.md',
          content: [...PROGRAM_CHILD, heading, '', '- a premise.', ''].join('\n'),
        },
      ]),
      [],
      `expected "${heading}" to satisfy the check`,
    );
  }
});

test('findInheritedPremisesViolations: a plan with NO program: key is out of scope', () => {
  assert.deepEqual(
    findInheritedPremisesViolations([
      {
        path: 'docs/superpowers/plans/ready/500-Other-standalone.md',
        content: '---\nstage: specced\n---\n\n# X\n',
      },
    ]),
    [],
  );
});

test('findInheritedPremisesViolations: a program child OUTSIDE ready/ is out of scope', () => {
  // pending-approval/ is still pre-spec-pass (the pass is what writes the section);
  // in-progress/ is already claimed and grandfathered; archive/ is history.
  for (const folder of ['pending-approval', 'in-progress', 'waiting-blocked', 'archive']) {
    assert.deepEqual(
      findInheritedPremisesViolations([
        {
          path: `docs/superpowers/plans/${folder}/500-Pipe-bite.md`,
          content: PROGRAM_CHILD.join('\n'),
        },
      ]),
      [],
      `expected ${folder}/ to be out of scope`,
    );
  }
});

test('findInheritedPremisesViolations: a category subfolder under ready/ is still in scope', () => {
  // classifyPlanPaths allows one optional lowercase category level (plan 2678); the
  // status segment is still rel.split('/')[0], so such a child must not slip the check.
  const v = findInheritedPremisesViolations([
    {
      path: 'docs/superpowers/plans/ready/denmark/500-Pipe-bite.md',
      content: PROGRAM_CHILD.join('\n'),
    },
  ]);
  assert.equal(v.length, 1);
  assert.match(v[0], /500-Pipe-bite\.md/);
});

// --- plan 3943 review round 1 ---------------------------------------------------------

test('findInheritedPremisesViolations [review]: an EMPTY section does not satisfy the check', () => {
  // A heading with nothing under it is the section's shape without its content — and the
  // whole point is the premises themselves, one line each.
  for (const tail of ['', '\n', '\n\n', '\n\n## Tasks\n\n- T1 do the thing.\n']) {
    const content = [...PROGRAM_CHILD, '## Inherited premises'].join('\n') + tail;
    assert.equal(
      findInheritedPremisesViolations([
        { path: 'docs/superpowers/plans/ready/500-Pipe-bite.md', content },
      ]).length,
      1,
      `expected an empty section (tail ${JSON.stringify(tail)}) to still be a violation`,
    );
  }
});

test('findInheritedPremisesViolations [review-2]: a section whose ONLY content is a fenced example is empty', () => {
  // The round-1 non-empty check trimmed the whole section, so a real heading followed by a
  // ```md illustration of what premises look like read as "has content".
  const content = [
    ...PROGRAM_CHILD,
    '## Inherited premises',
    '',
    '```md',
    '- phase_judges runs before phase_apply (thin/lib_thin_run.py:17917 / :17961).',
    '```',
    '',
  ].join('\n');
  assert.equal(
    findInheritedPremisesViolations([
      { path: 'docs/superpowers/plans/ready/500-Pipe-bite.md', content },
    ]).length,
    1,
  );
});

test('findInheritedPremisesViolations [review-2]: a real premise line PLUS a fenced example is fine', () => {
  const content = [
    ...PROGRAM_CHILD,
    '## Inherited premises',
    '',
    '- phase_judges runs before phase_apply (thin/lib_thin_run.py:17917 / :17961).',
    '',
    '```md',
    '(an illustration of the shape)',
    '```',
    '',
  ].join('\n');
  assert.deepEqual(
    findInheritedPremisesViolations([
      { path: 'docs/superpowers/plans/ready/500-Pipe-bite.md', content },
    ]),
    [],
  );
});

test('findInheritedPremisesViolations [review]: a heading inside a FENCED example does not satisfy it', () => {
  const content = [
    ...PROGRAM_CHILD,
    'A program child is expected to carry:',
    '',
    '```md',
    '## Inherited premises',
    '',
    '- phase_judges runs before phase_apply.',
    '```',
    '',
  ].join('\n');
  assert.equal(
    findInheritedPremisesViolations([
      { path: 'docs/superpowers/plans/ready/500-Pipe-bite.md', content },
    ]).length,
    1,
  );
});

test('findInheritedPremisesViolations: a PROSE mention of "Inherited premises" is not a heading', () => {
  const content = [
    ...PROGRAM_CHILD,
    'The parent lists its Inherited premises elsewhere; see 3796.',
    '',
  ].join('\n');
  assert.equal(
    findInheritedPremisesViolations([
      { path: 'docs/superpowers/plans/ready/500-Pipe-bite.md', content },
    ]).length,
    1,
  );
});

test('findStageFolderViolations: flags a specced plan resting in pending-approval/', () => {
  const entries = [
    {
      path: 'docs/superpowers/plans/pending-approval/500-Other-x.md',
      content: '---\nstage: specced\n---\n\n# X\n',
    },
  ];
  const v = findStageFolderViolations(entries);
  assert.equal(v.length, 1);
  assert.match(v[0], /500-Other-x\.md/);
  assert.match(v[0], /stage: specced/);
});

test('findStageFolderViolations: stage: stub in pending-approval/ is fine', () => {
  const entries = [
    {
      path: 'docs/superpowers/plans/pending-approval/501-Other-y.md',
      content: '---\nstage: stub\n---\n\n# Y\n',
    },
  ];
  assert.deepEqual(findStageFolderViolations(entries), []);
});

test('findStageFolderViolations: no stage key at all (legacy plan) is fine — grandfathered', () => {
  const entries = [
    { path: 'docs/superpowers/plans/pending-approval/502-Other-z.md', content: '# Z\n\nBody.\n' },
  ];
  assert.deepEqual(findStageFolderViolations(entries), []);
});

test('findStageFolderViolations: a specced plan in ready/ is out of scope for this check (write-time gate covers it)', () => {
  const entries = [
    {
      path: 'docs/superpowers/plans/ready/503-Other-w.md',
      content: '---\nstage: specced\n---\n\n# W\n',
    },
  ];
  assert.deepEqual(findStageFolderViolations(entries), []);
});

test('findStageFolderViolations: a stub in ready/ is also out of scope for this check (a different gate owns it)', () => {
  const entries = [
    {
      path: 'docs/superpowers/plans/ready/504-Other-w2.md',
      content: '---\nstage: stub\n---\n\n# W2\n',
    },
  ];
  assert.deepEqual(findStageFolderViolations(entries), []);
});

// plan 1426: parked/ is EXEMPT from the stage/folder invariant — a plan can be frozen
// at any stage (stub, specced, or absent), and the invariant only ever scopes to
// pending-approval/ in the first place, so this is a regression pin on that scoping.
test('findStageFolderViolations: a specced plan in parked/ is out of scope (frozen at any stage)', () => {
  const entries = [
    {
      path: 'docs/superpowers/plans/parked/509-Other-frozen.md',
      content: '---\nstage: specced\n---\n\n# Frozen\n',
    },
  ];
  assert.deepEqual(findStageFolderViolations(entries), []);
});

test('findStageFolderViolations: case-insensitive + comment-tolerant stage comparison', () => {
  const entries = [
    {
      path: 'docs/superpowers/plans/pending-approval/505-Other-v.md',
      content: '---\nstage: Specced # spec-pass verdict\n---\n\n# V\n',
    },
  ];
  assert.equal(findStageFolderViolations(entries).length, 1);
});

test('findStageFolderViolations: multiple violations across multiple entries are all reported', () => {
  const entries = [
    {
      path: 'docs/superpowers/plans/pending-approval/506-Other-a.md',
      content: '---\nstage: specced\n---\n\n# A\n',
    },
    {
      path: 'docs/superpowers/plans/pending-approval/507-Other-b.md',
      content: '---\nstage: stub\n---\n\n# B\n',
    },
    {
      path: 'docs/superpowers/plans/pending-approval/508-Other-c.md',
      content: '---\nstage: specced\n---\n\n# C\n',
    },
  ];
  const v = findStageFolderViolations(entries);
  assert.equal(v.length, 2);
  assert.ok(v.some((m) => m.includes('506-Other-a.md')));
  assert.ok(v.some((m) => m.includes('508-Other-c.md')));
});

// plan 2034 (R4a): waiting-grill/ admits BOTH stages — a plan can be parked for
// grilling before spec-pass (stub) or after (specced, when execution surfaced new
// operator questions). The stage/folder invariant is pending-approval-scoped by
// construction (the early `continue`), so neither may ever flag; these pins keep a
// future widening of the check from silently outlawing one of the two.
test('findStageFolderViolations: a specced plan in waiting-grill/ never flags (plan 2034 R4a)', () => {
  const entries = [
    {
      path: 'docs/superpowers/plans/waiting-grill/510-Other-g.md',
      content: '---\nstage: specced\n---\n\n# G\n\n## Grill questions\n\n1. Q?\n',
    },
  ];
  assert.deepEqual(findStageFolderViolations(entries), []);
});

test('findStageFolderViolations: a stub plan in waiting-grill/ never flags (plan 2034 R4a)', () => {
  const entries = [
    {
      path: 'docs/superpowers/plans/waiting-grill/511-Other-h.md',
      content: '---\nstage: stub\n---\n\n# H\n\n## Grill questions\n\n1. Q?\n',
    },
  ];
  assert.deepEqual(findStageFolderViolations(entries), []);
});

function fixture(options = {}) {
  const repo = makeIsolatedRepo({
    prefix: 'lint-plan-records',
    basename: '900-Coord-example.md',
    body: '---\nstage: specced\n---\n\n# Example\n',
    ...options,
  });
  const generated = spawnSync(process.execPath, [repo.toolPath('build-index.mjs')], {
    cwd: repo.dir,
    encoding: 'utf8',
    env: process.env,
  });
  assert.equal(generated.status, 0, generated.stderr);
  return repo;
}

function lint(repo, ...args) {
  // Current plan readers consume published authority. Publish only staged plan
  // fixtures; working-tree/spec edits remain inputs to their separate doc checks.
  if (repo.g('diff', '--cached', '--name-only', '--', 'docs/superpowers/plans').trim()) {
    repo.g('commit', '-qm', 'publish plan fixture');
    repo.g('push', '-q', 'origin', 'HEAD:master');
  }
  // Pre-push may export attribution for the real checkout; fixtures own their refs.
  const env = { ...process.env };
  delete env.COORD_DRIFT_BRANCH;
  delete env.COORD_DRIFT_BASE;
  const result = spawnSync(process.execPath, [repo.toolPath('lint-plan-index.mjs'), ...args], {
    cwd: repo.dir,
    encoding: 'utf8',
    env,
  });
  return { code: result.status ?? 1, stdout: result.stdout || '', stderr: result.stderr || '' };
}

function addPlan(repo, rel, content = '# Example\n') {
  const path = join(repo.dir, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  repo.g('add', rel);
}

test('CLI ignores active INDEX and frozen ledger drift and never changes either file', () => {
  const repo = fixture();
  try {
    const index =
      readFileSync(join(repo.dir, 'docs/INDEX.md'), 'utf8') +
      '\n<!-- INDEX:PLANS-START -->\nObsolete active plan copy.\n<!-- INDEX:PLANS-END -->\n';
    const ledger =
      '<!-- INDEX:PLANS-END -->\nMoved to `docs/superpowers/plans/archive/`:\n\n- `900-Coord-example.md` — historical entry.\n';
    writeFileSync(join(repo.dir, 'docs/INDEX.md'), index);
    writeFileSync(join(repo.dir, 'docs/PLANS-INDEX.md'), ledger);
    // An unrelated untracked, invalid plan from another session stays invisible.
    writeFileSync(
      join(repo.dir, 'docs/superpowers/plans/pending-approval/901-Coord-foreign.md'),
      '---\nstage: specced\n---\n',
    );
    for (const args of [[], ['--skip-generated-freshness']]) {
      const result = lint(repo, ...args);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(readFileSync(join(repo.dir, 'docs/INDEX.md'), 'utf8'), index);
      assert.equal(readFileSync(join(repo.dir, 'docs/PLANS-INDEX.md'), 'utf8'), ledger);
    }
    rmSync(join(repo.dir, 'docs/INDEX.md'));
    rmSync(join(repo.dir, 'docs/PLANS-INDEX.md'));
    const result = lint(repo, '--skip-generated-freshness');
    assert.equal(result.code, 0, result.stderr);
  } finally {
    repo.cleanup();
  }
});

test('CLI checks SPECS freshness and active filenames without comparing active plan lists', () => {
  const repo = fixture();
  try {
    addPlan(repo, 'docs/superpowers/specs/example.md', '# Example specification\n');
    const stale = lint(repo);
    assert.equal(stale.code, 1, stale.stderr);
    assert.match(stale.stderr, /SPECS.*STALE/);
    assert.equal(lint(repo, '--skip-generated-freshness').code, 0);
    repo.g('rm', '-f', 'docs/superpowers/specs/example.md');
    addPlan(repo, 'docs/superpowers/plans/ready/901-lowercase-bad.md');
    const invalid = lint(repo);
    assert.equal(invalid.code, 1, invalid.stderr);
    assert.match(invalid.stderr, /filename fails PLAN_FILENAME_RX/);
  } finally {
    repo.cleanup();
  }
});

test('CLI ignores missing/unreadable local projections but reports an authority fetch fault', () => {
  const repo = fixture();
  try {
    const path = join(repo.dir, repo.srcRel);
    rmSync(path);
    assert.equal(lint(repo, '--skip-generated-freshness').code, 0);
    mkdirSync(path);
    const unreadable = lint(repo, '--skip-generated-freshness');
    assert.equal(unreadable.code, 0, unreadable.stderr);
    rmSync(path, { recursive: true });
    repo.g('remote', 'set-url', 'origin', join(repo.dir, 'missing-origin.git'));
    const failedGit = lint(repo, '--skip-generated-freshness');
    assert.notEqual(failedGit.code, 0);
    assert.match(failedGit.stderr, /fetch|repository|remote/i);
  } finally {
    repo.cleanup();
  }
});

test('CLI retains plan record, file list, nesting and duplicate-id validation', async (t) => {
  const cases = [
    [
      'stage/folder',
      'pending-approval/901-Coord-staged.md',
      '---\nstage: specced\n---\n',
      /stage\/folder/,
    ],
    [
      'program premises',
      'ready/901-Coord-child.md',
      '---\nprogram: example\n---\n# Child\n',
      /inherited-premises/,
    ],
    [
      'shallow file',
      'ready/901-Coord-files.md',
      '# Files\n\n## Files this plan changes\n\n- `backend/`\n',
      /files-this-plan-changes/,
    ],
    [
      'glob file',
      'ready/901-Coord-files.md',
      '# Files\n\n## Files this plan changes\n\n- `scripts/*.mjs`\n',
      /files-this-plan-changes/,
    ],
    [
      'empty file list',
      'ready/901-Coord-files.md',
      '# Files\n\n## Files this plan changes\n\n',
      /files-this-plan-changes/,
    ],
    ['deep category', 'ready/infra/sub/901-Coord-deep.md', '# Deep\n', /EXACTLY one/],
    ['uppercase category', 'ready/Infra/901-Coord-case.md', '# Case\n', /lowercase/],
    ['archive category', 'archive/infra/901-Coord-old.md', '# Old\n', /stays FLAT/],
    ['duplicate id', 'archive/900-Coord-copy.md', '# Copy\n', /duplicate plan id/],
  ];
  const repo = fixture();
  try {
    for (const [name, rel, body, expected] of cases) {
      await t.test(name, () => {
        const path = `docs/superpowers/plans/${rel}`;
        addPlan(repo, path, body);
        try {
          const result = lint(repo);
          assert.equal(result.code, 1, result.stderr);
          assert.match(result.stderr, expected);
        } finally {
          repo.g('rm', '-f', path);
        }
      });
    }
    addPlan(
      repo,
      'docs/superpowers/plans/ready/infra/901-Coord-valid.md',
      '# Valid\n\n## Files this plan changes\n\n- `scripts/example.mjs`\n',
    );
    addPlan(repo, 'docs/superpowers/plans/ready/9000-Coord-distinct.md');
    addPlan(repo, 'docs/superpowers/plans/archive/900-addendum-notes.md');
    addPlan(repo, 'docs/superpowers/plans/archive/4232-Pipe-stage6-shared-service-tag-meaning.md');
    addPlan(repo, 'docs/superpowers/plans/waiting-operator/4232-Coord-existing.md');
    const result = lint(repo);
    assert.equal(result.code, 0, result.stderr);
    const third = 'docs/superpowers/plans/ready/4232-Coord-third.md';
    addPlan(repo, third);
    assert.equal(lint(repo).code, 1, 'the archive waiver never admits a third matching id');
    repo.g('rm', '-f', third);
    addPlan(repo, 'docs/superpowers/plans/ready/4232-Pipe-stage6-shared-service-tag-meaning.md');
    assert.equal(lint(repo).code, 1, 'copying a waived basename outside archive is not waived');
  } finally {
    repo.cleanup();
  }
});

test('CLI tolerates inherited record drift until Phase 4 but rejects local record changes', () => {
  const repo = fixture({ startFolder: 'pending-approval' });
  try {
    assert.equal(lint(repo).code, 1, 'master keeps strict record validation');
    repo.g('checkout', '-qb', 'worktree-inherited');
    const hits = join(repo.dir, 'hits.txt');
    // Documented telemetry output is checked through the CLI environment seam.
    const prior = process.env.COORD_PUSH_TELEMETRY_HITS_FILE;
    process.env.COORD_PUSH_TELEMETRY_HITS_FILE = hits;
    try {
      const inherited = lint(repo);
      assert.equal(inherited.code, 0, inherited.stderr);
      assert.match(inherited.stderr, /inherited master drift/);
      assert.equal(readFileSync(hits, 'utf8'), 'index\n');
    } finally {
      if (prior === undefined) delete process.env.COORD_PUSH_TELEMETRY_HITS_FILE;
      else process.env.COORD_PUSH_TELEMETRY_HITS_FILE = prior;
    }
    writeFileSync(
      join(repo.dir, 'docs/INDEX.md'),
      readFileSync(join(repo.dir, 'docs/INDEX.md'), 'utf8') + '\nOrdinary navigation edit\n',
    );
    assert.equal(lint(repo).code, 0, 'INDEX edits do not own record drift');
    writeFileSync(join(repo.dir, repo.srcRel), '---\nstage: specced\n---\n# Local change\n');
    const local = lint(repo);
    assert.equal(local.code, 1, 'dirty legacy plan inputs still prevent inherited-drift tolerance');
  } finally {
    repo.cleanup();
  }
});
