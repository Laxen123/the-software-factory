import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
// scripts/build-index.test.mjs
// plan 651: regression — a half-staged `git mv` close-out can leave `git ls-files`
// listing a plan's OLD in-progress path while the working file already sits at
// archive/ on disk. build-index's collectPlans used to `readFileSync` that path and
// ENOENT-crash the whole INDEX regen (step 4 of the 642 land recovery). It must now
// skip the tracked-but-missing path with a warning, never throw.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectPlans } from './build-index.mjs';

function enoent() {
  const e = new Error('ENOENT: no such file or directory');
  e.code = 'ENOENT';
  throw e;
}

test('plan 651: collectPlans skips a tracked-but-missing plan path instead of ENOENT-crashing', () => {
  const lsFiles = () => [
    'docs/superpowers/plans/in-progress/651-Infra-gone.md', // tracked, missing on disk (half-staged)
    'docs/superpowers/plans/ready/652-Infra-here.md', // present + readable
  ];
  const readFile = (rel) =>
    rel.endsWith('651-Infra-gone.md') ? enoent() : '---\nsummary: still here\n---\n# 652 here\n';

  let result;
  assert.doesNotThrow(() => {
    result = collectPlans({ lsFiles, readFile });
  });
  // only the readable plan is indexed; the missing one is skipped (not crashed on)
  assert.equal(result.plans.length, 1, 'only the readable plan is indexed');
  assert.equal(result.plans[0].basename, '652-Infra-here.md');
  assert.ok(
    result.warnings.some((w) => /651-Infra-gone\.md.*missing on disk/.test(w)),
    'a half-staged-rename warning is recorded for the skipped path',
  );
});

test('plan 651: collectPlans rethrows a NON-ENOENT read error (a real failure is not swallowed)', () => {
  const lsFiles = () => ['docs/superpowers/plans/ready/653-Infra-x.md'];
  const readFile = () => {
    const e = new Error('EACCES: permission denied');
    e.code = 'EACCES';
    throw e;
  };
  assert.throws(() => collectPlans({ lsFiles, readFile }), /EACCES/);
});

// ── plan 1945: a bad-filename ACTIVE plan is a loud ERROR, not a silent skip ────────
test('plan 1945: collectPlans ERRORs (not silently skips) a lowercase-tag ACTIVE plan (the 1928 repro)', () => {
  const lsFiles = () => [
    'docs/superpowers/plans/ready/1928-tooling-routine-ctl-no-llm-trigger-cli.md',
    'docs/superpowers/plans/ready/1929-Infra-fine.md',
  ];
  const readFile = (rel) =>
    rel.endsWith('1929-Infra-fine.md')
      ? '---\nsummary: fine\n---\n# 1929 fine'
      : '---\nsummary: bad tag\n---\n# 1928 bad tag';
  const { plans, errors } = collectPlans({ lsFiles, readFile });
  assert.equal(plans.length, 1, 'the bad-filename plan is NOT indexed');
  assert.equal(plans[0].basename, '1929-Infra-fine.md');
  assert.equal(errors.length, 1);
  assert.match(errors[0], /1928-tooling-routine-ctl-no-llm-trigger-cli\.md.*PLAN_FILENAME_RX/s);
});

test('plan 1945: collectPlans exempts FOG.md by name, never by loosening the regex', () => {
  // FOG.md lives at the plans ROOT (no STATUS_ORDER subfolder), so it's already
  // filtered out upstream by the folder check — this fixture proves the allowlist
  // path is ALSO harmless if FOG.md (or a sanctioned sibling) ever sat inside one.
  const lsFiles = () => ['docs/superpowers/plans/ready/FOG.md'];
  const readFile = () => '# Plan-shaped material not yet a plan';
  const { plans, errors } = collectPlans({ lsFiles, readFile });
  assert.equal(plans.length, 0, 'FOG.md is not indexed as a plan bullet');
  assert.equal(errors.length, 0, 'FOG.md is exempt, not an error');
});

// ── plan 4122: lane-keeper files (README.md/README.txt) skip silently ────────
test('plan 4122: collectPlans skips a README.md/README.txt lane keeper silently, no error, no warning', () => {
  const lsFiles = () => [
    'docs/superpowers/plans/parked/README.md',
    'docs/superpowers/plans/waiting-grill/README.txt',
    'docs/superpowers/plans/waiting-grill/1928-Infra-fine.md',
  ];
  const readFile = (rel) =>
    rel.endsWith('1928-Infra-fine.md')
      ? '---\nsummary: fine\n---\n# 1928 fine'
      : '# lane keeper, not a plan';
  const { plans, errors, warnings } = collectPlans({ lsFiles, readFile });
  assert.equal(plans.length, 1, 'only the real plan is indexed');
  assert.equal(plans[0].basename, '1928-Infra-fine.md');
  assert.equal(errors.length, 0, 'a README keeper is never a PLAN_FILENAME_RX error');
  assert.equal(warnings.length, 0, 'a README keeper is never a warning either — a silent skip');
});

// gpt-review finding 4038e4 (altitude): the keeper skip is a LANE-keeper exemption, so it
// must be keyed to a DIRECT status-folder entry (`category === null`), not to the basename
// alone. A categorised `ready/infra/README.md` is a misplaced file, not a lane keeper —
// silently skipping it would reinstate exactly the plan-1928 invisibility the ERROR exists
// to prevent, one directory level down.
test('plan 4122: a README inside a CATEGORY folder is NOT a lane keeper — it still ERRORs', () => {
  const lsFiles = () => ['docs/superpowers/plans/ready/infra/README.md'];
  const readFile = () => '# misplaced, not a lane keeper';
  const { plans, errors } = collectPlans({ lsFiles, readFile });
  assert.equal(plans.length, 0);
  assert.equal(errors.length, 1, 'a categorised README is not exempt');
  assert.match(errors[0], /ready\/infra\/README\.md.*PLAN_FILENAME_RX/s);
});

test('plan 4122: a genuinely malformed basename still ERRORs — the keeper skip does not loosen PLAN_FILENAME_RX', () => {
  const lsFiles = () => ['docs/superpowers/plans/ready/1928-tooling-bad-tag.md'];
  const readFile = () => '---\nsummary: bad tag\n---\n# 1928 bad tag';
  const { plans, errors } = collectPlans({ lsFiles, readFile });
  assert.equal(plans.length, 0);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /1928-tooling-bad-tag\.md.*PLAN_FILENAME_RX/s);
});

test('plan 1945: collectPlans stays clean (no errors) when every ACTIVE plan matches the shape', () => {
  const lsFiles = () => ['docs/superpowers/plans/ready/1930-Infra-fine.md'];
  const readFile = () => '---\nsummary: fine\n---\n# 1930 fine';
  const { errors } = collectPlans({ lsFiles, readFile });
  assert.equal(errors.length, 0);
});

// Malformed active filenames remain a check-only refusal.
test('plan 1945: malformed active filenames fail check while default regen completes', (t) => {
  t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'log', () => {});
  const r = indexRepo();
  try {
    r.put('docs/superpowers/plans/ready/5500-tooling-invisible.md', r.plan(5500, 'bad'));
    r.g('add', '-A');
    assert.equal(main({ root: r.dir, argv: [] }), 0);
    assert.equal(main({ root: r.dir, argv: ['--check'] }), 1);
  } finally {
    r.cleanup();
  }
});

// ── collectSpecs (plan 856) ─────────────────────────────────────────────────
import { collectSpecs } from './build-index.mjs';

test('plan 856: collectSpecs maps tracked spec paths to display paths + blurbs', () => {
  const lsFiles = () => [
    'docs/superpowers/specs/2026-06-09-foo-design.md',
    'docs/superpowers/specs/archive/2026-04-14-bar.md',
  ];
  const readFile = (rel) =>
    rel.endsWith('foo-design.md')
      ? '---\ntitle: Foo design\n---\n# Foo'
      : '# Bar archived spec\n\nbody';
  const { specs, warnings } = collectSpecs({ lsFiles, readFile });
  assert.equal(specs.length, 2);
  assert.deepEqual(
    specs.find((s) => s.displayPath === '2026-06-09-foo-design.md'),
    { displayPath: '2026-06-09-foo-design.md', blurb: 'Foo design' },
  );
  assert.deepEqual(
    specs.find((s) => s.displayPath === 'archive/2026-04-14-bar.md'),
    { displayPath: 'archive/2026-04-14-bar.md', blurb: 'Bar archived spec' },
  );
  assert.equal(warnings.length, 0);
});

test('plan 856: collectSpecs warns (but does not crash) on a spec with no blurb source', () => {
  const lsFiles = () => ['docs/superpowers/specs/2026-06-09-empty.md'];
  const readFile = () => 'no heading, no frontmatter at all';
  const { specs, warnings } = collectSpecs({ lsFiles, readFile });
  assert.equal(specs[0].blurb, '(no summary)');
  assert.ok(warnings.some((w) => /no frontmatter summary\/title or H1/.test(w)));
});

test('plan 856: collectSpecs skips a tracked-but-missing spec path instead of crashing', () => {
  const lsFiles = () => [
    'docs/superpowers/specs/2026-06-09-gone.md',
    'docs/superpowers/specs/2026-06-10-here.md',
  ];
  const readFile = (rel) => (rel.endsWith('gone.md') ? enoent() : '# Here');
  let result;
  assert.doesNotThrow(() => {
    result = collectSpecs({ lsFiles, readFile });
  });
  assert.equal(result.specs.length, 1);
  assert.equal(result.specs[0].displayPath, '2026-06-10-here.md');
  assert.ok(result.warnings.some((w) => /gone\.md.*missing on disk/.test(w)));
});

// ── plan 2678: category subfolders — collectPlans/renderPlansBlock ──────────
// Before this plan, statusAndBasename split on the FIRST slash only, so a plan at
// `ready/<cat>/NNNN-Coord-x.md` produced `basename: "<cat>/NNNN-Coord-x.md"` — a
// string PLAN_FILENAME_RX can never match (it requires the id at position 0). That
// turned a legal categorised `git mv` into a hard "INVISIBLE to docs/INDEX.md" error
// on every push (the plan-1928 failure mode, now hit by DESIGN instead of by mistake).
import { renderPlansBlock } from './build-index-lib.mjs';

// ONE fixture for the two tests below (they assert two halves of the same scenario —
// the collected record and the bullet it renders into). Duplicating the literals let a
// future edit to one copy silently leave the other asserting against stale input.
const NESTED_FIXTURE = {
  lsFiles: () => ['docs/superpowers/plans/ready/infra/2679-Coord-nested.md'],
  readFile: () => '---\nsummary: nested under a category\n---\n# 2679 nested',
};

test('plan 2678: collectPlans indexes a category-subfolder plan with a BARE basename and no error', () => {
  const { plans, errors } = collectPlans(NESTED_FIXTURE);
  assert.equal(errors.length, 0, 'a legally categorised plan must not fail PLAN_FILENAME_RX');
  assert.equal(plans.length, 1);
  assert.deepEqual(plans[0], {
    status: 'ready',
    category: 'infra',
    basename: '2679-Coord-nested.md', // BARE — not "infra/2679-Coord-nested.md"
    marker: '🟩',
    summary: 'nested under a category',
  });
});

test('plan 2678: the rendered INDEX bullet for a category-subfolder plan names its real relative path', () => {
  const { plans } = collectPlans(NESTED_FIXTURE);
  const block = renderPlansBlock(plans);
  assert.ok(
    block.includes('→ `ready/infra/2679-Coord-nested.md`'),
    'the bullet must name the REAL path (with category), not a flattened ready/<basename>',
  );
});

test('plan 2678: a FLAT corpus still renders byte-identical to the pre-2678 shape', () => {
  const lsFiles = () => [
    'docs/superpowers/plans/ready/2680-Coord-flat.md',
    'docs/superpowers/plans/in-progress/2681-Infra-other.md',
  ];
  const readFile = (rel) =>
    rel.endsWith('2680-Coord-flat.md')
      ? '---\nsummary: Flat plan.\n---\n# 2680 flat'
      : '---\nsummary: Other plan.\n---\n# 2681 other';
  const { plans, errors } = collectPlans({ lsFiles, readFile });
  assert.equal(errors.length, 0);
  const block = renderPlansBlock(plans);
  assert.equal(
    block,
    [
      '<!-- INDEX:PLANS-START (generated by scripts/build-index.mjs — do not hand-edit between the sentinels) -->',
      '',
      '**in-progress/**',
      '',
      '- 🟩 Other plan. → `in-progress/2681-Infra-other.md`',
      '',
      '**ready/**',
      '',
      '- 🟩 Flat plan. → `ready/2680-Coord-flat.md`',
      '',
      '<!-- INDEX:PLANS-END -->',
    ].join('\n'),
  );
});

test('split entry index collects active plans only, never archive ledger rows', () => {
  const { plans } = collectPlans({
    lsFiles: () => [
      'docs/superpowers/plans/ready/5026-Coord-active.md',
      'docs/superpowers/plans/archive/5000-Coord-done.md',
    ],
    readFile: () => '---\nsummary: Active.\n---\n# Plan',
    loadConfig: () => ({}),
  });
  assert.equal(plans.length, 1);
  const block = renderPlansBlock(plans);
  assert.match(block, /5026-Coord-active/);
  assert.doesNotMatch(block, /5000-Coord-done|Recent handoffs|docs\/handoffs\//);
});

// ── plan 5400 Phase 2 step A: regenerateIndexContent(io) — same INDEX from disk or from a commit ─
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
// front-door-ok: regenerateIndex is the exported legacy INDEX regeneration API; directory-only fixtures inject IO and the CLI is exercised below.
import {
  regenerateIndex as storedRegenerateIndex,
  regenerateIndexContent,
  refreshedIndexText,
  isSpecPath,
  renderIndexContent,
  main as storedMain,
} from './build-index.mjs';
import {
  INDEX_PLANS_START,
  INDEX_PLANS_END,
  INDEX_SPECS_START,
  INDEX_SPECS_END,
} from './build-index-lib.mjs';
import { treeReaderAt } from './coord-git.mjs';
import { ioFromDir, ioFromReader, overlayIo } from './tree-io.mjs';
// These unit fixtures deliberately exercise checkout input, including staged changes.
const regenerateIndex = (dir) => storedRegenerateIndex(dir, { io: ioFromDir(dir) });
const main = (options) => storedMain({ ...options, io: ioFromDir(options.root) });
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtemp5400 = trackedMkdtempSync();

function indexRepo() {
  const root = mkdtemp5400(join(tmpdir(), 'build-index-io-'));
  const dir = join(root, 'repo');
  const g = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
  execFileSync('git', ['init', '-q', '-b', 'master', dir]);
  g('config', 'user.email', 't@t.t');
  g('config', 'user.name', 't');
  g('config', 'core.autocrlf', 'false');
  const put = (rel, body) => {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), body);
  };
  const plan = (id, summary) => `---\nsummary: '${summary}'\n---\n\n# ${id} ${summary}\n`;
  put(
    'docs/INDEX.md',
    [
      '# Index',
      '',
      INDEX_SPECS_START,
      'stale specs',
      INDEX_SPECS_END,
      '',
      '## Plans',
      '',
      INDEX_PLANS_START,
      'stale plans',
      INDEX_PLANS_END,
      '',
    ].join('\n'),
  );
  put('docs/superpowers/plans/ready/5501-Coord-alpha.md', plan(5501, 'alpha'));
  put('docs/superpowers/plans/in-progress/5502-Coord-beta.md', plan(5502, 'beta'));
  put('docs/superpowers/plans/ready/infra/5503-Infra-gamma.md', plan(5503, 'gamma'));
  put('docs/superpowers/plans/archive/5400-Coord-old.md', plan(5400, 'old'));
  put('docs/superpowers/specs/2026-10-27-a-design.md', '---\nsummary: a design\n---\n# A\n');
  put('docs/superpowers/specs/archive/2026-01-01-old.md', '# Old spec\n');
  g('add', '-A');
  g('commit', '-qm', 'corpus');
  const sha = g('rev-parse', 'HEAD').trim();
  return {
    root,
    dir,
    g,
    put,
    plan,
    sha,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test('5400: regenerateIndexContent is identical from regenerateIndex(dir), ioFromDir and a tree reader', () => {
  const r = indexRepo();
  try {
    const fromDir = regenerateIndex(r.dir);
    const fromIoDir = regenerateIndexContent(ioFromDir(r.dir));
    const fromTree = regenerateIndexContent(ioFromReader(treeReaderAt(r.dir, r.sha)));
    assert.equal(fromIoDir, fromDir);
    assert.equal(fromTree, fromDir);
    assert.doesNotMatch(fromTree, /5501-Coord-alpha\.md/);
    assert.doesNotMatch(fromTree, /INDEX:PLANS/);
    assert.doesNotMatch(fromTree, /5400-Coord-old/, 'archive plans are not active bullets');
    assert.match(fromTree, /2026-10-27-a-design\.md` — a design/);
    assert.doesNotMatch(fromTree, /stale (plans|specs)/);
  } finally {
    r.cleanup();
  }
});

test('5400: the tree reader ignores working-tree edits; overlayIo equals committing the change first', () => {
  const r = indexRepo();
  try {
    // dirt on disk never reaches a tree-based regen
    r.put('docs/superpowers/plans/ready/5509-Coord-dirt.md', r.plan(5509, 'dirt'));
    const tree = ioFromReader(treeReaderAt(r.dir, r.sha));
    assert.doesNotMatch(regenerateIndexContent(tree), /5509/);
    rmSync(join(r.dir, 'docs/superpowers/plans/ready/5509-Coord-dirt.md'));
    // a move (delete + create) layered over the tip regenerates as if committed
    const from = 'docs/superpowers/plans/ready/5501-Coord-alpha.md';
    const to = 'docs/superpowers/plans/in-progress/5501-Coord-alpha.md';
    const pending = overlayIo(tree, { [from]: null, [to]: tree.read(from) });
    const overlaid = regenerateIndexContent(pending);
    r.g('mv', from, to);
    r.g('commit', '-qm', 'move');
    const committed = regenerateIndexContent(
      ioFromReader(treeReaderAt(r.dir, r.g('rev-parse', 'HEAD').trim())),
    );
    assert.equal(overlaid, committed);
    assert.equal(overlaid, regenerateIndex(r.dir));
    assert.doesNotMatch(overlaid, /INDEX:PLANS/);
    assert.match(renderIndexContent(pending), /in-progress\/5501-Coord-alpha\.md/);
  } finally {
    r.cleanup();
  }
});

test('refreshedIndexText returns null for a tree without an index', () => {
  const r = indexRepo();
  try {
    r.g('rm', 'docs/INDEX.md');
    r.g('commit', '-qm', 'remove index');
    assert.equal(refreshedIndexText(ioFromReader(treeReaderAt(r.dir, 'HEAD'))), null);
  } finally {
    r.cleanup();
  }
});

test('refreshedIndexText returns null for a current index', () => {
  const r = indexRepo();
  try {
    r.put('docs/INDEX.md', regenerateIndex(r.dir));
    r.g('commit', '-qam', 'refresh index');
    assert.equal(refreshedIndexText(ioFromReader(treeReaderAt(r.dir, 'HEAD'))), null);
  } finally {
    r.cleanup();
  }
});

test('refreshedIndexText adds only the pending spec bullet', () => {
  const r = indexRepo();
  try {
    r.put('docs/INDEX.md', regenerateIndex(r.dir));
    r.g('commit', '-qam', 'refresh index');
    const tree = ioFromReader(treeReaderAt(r.dir, 'HEAD'));
    const pending = overlayIo(tree, { 'docs/superpowers/specs/widget.md': '# Widget design\n' });
    const next = refreshedIndexText(pending);
    const bullet = '- `widget.md` — Widget design\n';
    assert.ok(next.includes(bullet));
    assert.equal(next.replace(bullet, ''), tree.read('docs/INDEX.md'));
  } finally {
    r.cleanup();
  }
});

test('isSpecPath selects Markdown throughout the spec directory', () => {
  assert.equal(isSpecPath('docs/superpowers/specs/a.md'), true);
  assert.equal(isSpecPath('docs/superpowers/specs/archive/b.md'), true);
  assert.equal(isSpecPath('docs/superpowers/specs/x/shot.png'), false);
  assert.equal(isSpecPath('docs/superpowers/specs-old/a.md'), false);
  assert.equal(isSpecPath('docs/runbooks/a.md'), false);
});

test('5401: rendered archives preserve historical notes, orphan rows, and exact duplicate-id filenames', () => {
  const r = indexRepo();
  try {
    const orphan =
      '- `5300-Coord-no-file.md` _(no archive plan file — body retained inline)_ Unique historical narrative.';
    const old =
      '- `5400-Coord-old.md` — archived 2026-10-01 (session 1), merged `aaa111`. Folded into another plan.';
    const collision =
      '- `5400-Coord-different.md` — archived 2026-10-01, reviewed branch tip `aaa111`. Superseded, retained without file.';
    r.put(
      'docs/PLANS-INDEX.md',
      `# Archived plans\n\n${old}\n${collision}\n${orphan}\n- \`5501-Coord-alpha.md\` — archived 2026-10-01.\n- \`5507-Coord-parked.md\` — archived 2026-10-01.\n- \`5509-Coord-rearchived.md\` — archived 2026-10-01, merged \`deadbeef\`. Old closure.\n`,
    );
    r.put('docs/superpowers/plans/parked/5507-Coord-parked.md', r.plan(5507, 'parked'));
    r.put('docs/superpowers/plans/archive/5400-Coord-old.md', '---\nmergedSha: bbb222\n---\n# Old');
    r.put(
      'docs/superpowers/plans/archive/5509-Coord-rearchived.md',
      '---\narchivedAt: 2026-10-28\n---\n# Reclosed',
    );
    r.put(
      'docs/superpowers/plans/archive/5504-Coord-fresh.md',
      '---\narchivedAt: 2026-10-28\nmergedSha: ccc333\narchiveNote: Superseded by current plan.\n---\n# Fresh',
    );
    r.put(
      'docs/superpowers/plans/archive/5505-Coord-unindexed.md',
      '# Archived file with no ledger row',
    );
    for (const [id, delivery] of [
      [5506, 'merged'],
      [5508, 'reviewed branch tip'],
    ]) {
      r.put(
        `docs/superpowers/plans/archive/${id}-Coord-landed.md`,
        `---\narchivedAt: 2026-10-28\nmergedSha: abc123\narchiveNote: 'archived 2026-10-28 (session 1), ${delivery} \`abc123\`. Batch context.'\n---\n# Landed`,
      );
    }
    r.put(
      'docs/superpowers/plans/archive/2026-04-01-legacy-plan.md',
      '# Historical filename before the active naming rule',
    );
    r.g('add', '-A');
    const source = ioFromDir(r.dir);
    const seen = new Set();
    const once = (key) => {
      assert.ok(!seen.has(key), `renderer repeats corpus IO: ${key}`);
      seen.add(key);
    };
    const view = renderIndexContent({
      ...source,
      list(prefix, options) {
        once(`list:${prefix}`);
        return source.list(prefix, options);
      },
      read(rel) {
        once(`read:${rel}`);
        return source.read(rel);
      },
    });
    assert.match(view, /ready\/5501-Coord-alpha\.md/);
    assert.match(
      view,
      /5400-Coord-old\.md` — archived 2026-10-01, ref `bbb222`\. Folded into another plan\./,
    );
    assert.match(
      view,
      /5504-Coord-fresh\.md` — archived 2026-10-28, ref `ccc333`\. Superseded by current plan\./,
    );
    assert.match(view, /5505-Coord-unindexed\.md` — archived\./);
    assert.match(view, /2026-04-01-legacy-plan\.md` — archived\./);
    assert.ok(view.includes(collision));
    assert.ok(view.includes(orphan));
    const archiveView = view.slice(view.indexOf('## Archived plans'));
    assert.doesNotMatch(archiveView, /5501-Coord-alpha|5507-Coord-parked/);
    assert.match(archiveView, /5509-Coord-rearchived\.md` — archived 2026-10-28\.\n/);
    assert.doesNotMatch(archiveView, /deadbeef|Old closure/);
    for (const id of [5506, 5508]) {
      assert.ok(
        archiveView.includes(
          `- \`${id}-Coord-landed.md\` — archived 2026-10-28, ref \`abc123\`. Batch context.`,
        ),
      );
    }
    assert.equal(view.split('5400-Coord-old.md').length - 1, 1);
    r.put(
      'docs/superpowers/plans/archive/5508-Coord-landed.md',
      '---\narchivedAt: 2026-10-28\nmergedSha: abc123\narchiveNote: Manual replacement note.\n---\n# Landed',
    );
    assert.match(
      renderIndexContent(ioFromDir(r.dir)),
      /5508-Coord-landed\.md` — archived 2026-10-28, ref `abc123`\. Manual replacement note\.\n/,
      'replacing the note never changes the ref into a merge claim',
    );
  } finally {
    r.cleanup();
  }
});

test('5401: default/check maintain static plans pointer and SPECS only; print writes no files', (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  const rendered = [];
  t.mock.method(process.stdout, 'write', (text) => {
    rendered.push(String(text));
    return true;
  });
  const r = indexRepo();
  try {
    assert.equal(main({ root: r.dir, argv: [] }), 0);
    const stored = readFileSync(join(r.dir, 'docs/INDEX.md'), 'utf8');
    assert.doesNotMatch(stored, /INDEX:PLANS|5501-Coord-alpha/);
    assert.match(stored, /node scripts\/build-index\.mjs --print/);
    assert.equal(regenerateIndex(r.dir), stored, 'static migration is idempotent');
    r.put('docs/superpowers/plans/ready/5501-Coord-alpha.md', r.plan(5501, 'Changed after regen'));
    assert.equal(
      main({ root: r.dir, argv: ['--check'] }),
      0,
      'plan summaries do not affect stored freshness',
    );
    assert.equal(main({ root: r.dir, argv: ['--print'] }), 0);
    assert.ok(rendered.join('').includes('Changed after regen'));
    assert.ok(rendered.join('').includes('## Archived plans'));
    assert.equal(readFileSync(join(r.dir, 'docs/INDEX.md'), 'utf8'), stored);
    r.put('docs/superpowers/specs/2026-10-27-a-design.md', '# Changed spec');
    assert.equal(main({ root: r.dir, argv: ['--check'] }), 1, 'spec freshness remains enforced');
  } finally {
    r.cleanup();
  }
});

test('current index reads committed authority and refuses an unreachable origin', (t) => {
  const output = [];
  t.mock.method(process.stdout, 'write', (text) => {
    output.push(String(text));
    return true;
  });
  const r = indexRepo();
  try {
    const origin = join(r.root, 'origin.git');
    execFileSync('git', ['init', '--bare', '-q', origin]);
    r.g('remote', 'add', 'origin', origin);
    r.g('push', '-q', 'origin', 'HEAD:master');
    r.put('docs/superpowers/plans/ready/5501-Coord-alpha.md', r.plan(5501, 'Dirty projection'));
    assert.equal(storedMain({ root: r.dir, argv: ['--print'] }), 0);
    assert.match(output.join(''), /5501-Coord-alpha/);
    assert.doesNotMatch(output.join(''), /Dirty projection/);
    r.g('remote', 'set-url', 'origin', join(r.root, 'gone.git'));
    assert.throws(() => storedMain({ root: r.dir, argv: ['--print'] }), /plan-store fetch-fault/);
  } finally {
    r.cleanup();
  }
});
