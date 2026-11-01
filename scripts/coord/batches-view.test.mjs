import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
// scripts/batches-view.test.mjs (plan 1373, Task 5; path-move + --html plan 1430)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseBatchesTable,
  parseFableLane,
  parseNotBatched,
  parseDependenciesBlock,
  parseProposedMd,
  findMemberPlan,
  modelIcon,
  depsForBatch,
  renderDepsCell,
  annotateBatch,
  renderFlagCell,
  dispWidth,
  renderTable,
  resolveProposedPath,
  legacyDeprecationMessage,
  escapeHtml,
  renderRosterHtml,
  parsePlanBasename,
  extractCostLine,
  truncateText,
  scanReadyPlans,
  groupReadyPlans,
  batchMembershipMap,
  renderReadyRoster,
  loadBatchFolders,
  hasBatchFolders,
  loadFolderRoster,
  legacyManifestSlugs,
  resolveRoster,
} from './batches-view.mjs';
// plan 3341 delta-review follow-up (key 2740d4): the single source for the (lane, marker,
// test) triple effectiveLane's filename-segment FALLBACK now walks generically — imported
// here so the new coverage test below builds its fixtures from the table itself, never a
// hardcoded 'FABLE-'/'SOL-' literal.
import { LANE_SEGMENTS } from './plan-lane-segments.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();

const SCRIPT_PATH = fileURLToPath(new URL('./batches-view.mjs', import.meta.url));

// Current readers require a reachable authority even before plans-ref activation.
function fixtureGit(root, ...args) {
  const result = execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  if (args[0] === 'commit')
    execFileSync('git', ['-C', root, 'push', '-q', 'origin', 'HEAD:master']);
  return result;
}

// A fixture proposed.md carrying: a table with two batches, a Fable-lane
// section, a Not-batched section, and a ## Dependencies block (D4 format) —
// one edge that only touches batch-alpha's members, one batch-vs-batch
// overlap, one edge with a reason, and a comment line to prove it's ignored.
const FIXTURE_WITH_DEPS = `# Proposed execution batches

## Batches (all members ready + specced + claude, banners homogeneous per batch)

| Batch slug | Lane | Members | Theme |
|---|---|---|---|
| \`batch-alpha\` | 🟩 | 100, 101 | Alpha theme. |
| \`batch-beta\` | 🟥 | 200, 201 | Beta theme. |

## Fable lane (NOT batch-train — orchestrated-execution, Sonnet conductor can't ride these)

- \`300\` (something) — ready/, \`execModel: fable\`; runs via orchestrated-execution.

## Not batched (ready/ singles), with reasons

- \`400\` — no coherent partner. Run solo.

## Dependencies

\`\`\`dependencies
100 blocked-by 200
batch-alpha overlaps batch-beta : record-034 shard collision
# a comment line, ignored
101 order-after 999
this line is junk and must not crash the parser
\`\`\`
`;

// Same batches/lane/singles content, MINUS the ## Dependencies section —
// the shape of the LIVE proposed.md at authoring time (D4 not emitted yet).
const FIXTURE_NO_DEPS = FIXTURE_WITH_DEPS.slice(0, FIXTURE_WITH_DEPS.indexOf('## Dependencies'));

// findMemberPlan (plan 1373 review fix G) resolves plan ids via the canonical
// lsPlans/resolvePlanRel/statusOf helpers (scripts/move-plan.mjs), which read
// the git index — so the fixture must be a real (if minimal) git repo with the
// plan files actually tracked under docs/superpowers/plans/<status>/, not a
// bare directory tree.
function makePlansFixture() {
  const root = mkdtempSync(join(tmpdir(), 'batches-view-plans-'));
  const g = (...a) => fixtureGit(root, ...a);
  g('init', '-q', '-b', 'master');
  g('config', 'user.email', 't@t.t');
  g('config', 'user.name', 'T');
  g('config', 'commit.gpgsign', 'false');
  g('config', 'core.autocrlf', 'false');
  const origin = mkdtempSync(join(tmpdir(), 'batches-view-origin-'));
  execFileSync('git', ['init', '--bare', '-q', origin]);
  g('remote', 'add', 'origin', origin);
  const readyDir = join(root, 'docs', 'superpowers', 'plans', 'ready');
  const inProgressDir = join(root, 'docs', 'superpowers', 'plans', 'in-progress');
  mkdirSync(readyDir, { recursive: true });
  mkdirSync(inProgressDir, { recursive: true });
  // 100: ready/, unstamped plan (the Claude default).
  writeFileSync(
    join(readyDir, '100-DQ-alpha-member-one.md'),
    "---\nsummary: 'alpha one'\n---\n\n# 100 alpha one\n",
  );
  // 101: ready/, legacy FABLE- filename segment + current Claude frontmatter.
  writeFileSync(
    join(readyDir, '101-FABLE-DQ-alpha-member-two.md'),
    "---\nsummary: 'alpha two'\nexecModel: claude\n---\n\n# 101 alpha two\n",
  );
  // 200: drifted — claimed into in-progress/ since the roster was written.
  writeFileSync(
    join(inProgressDir, '200-Infra-beta-member-one.md'),
    "---\nsummary: 'beta one'\n---\n\n# 200 beta one\n",
  );
  // 201: intentionally absent (simulates a member whose plan can't be found).
  g('add', '-A');
  g('commit', '-qm', 'seed plans');
  return root;
}

// plan 3341: adds a `102` sol member (ready/, SOL- filename segment + matching frontmatter,
// mirroring 101's legacy filename shape) to an EXISTING makePlansFixture() root, as its own commit —
// kept OUT of makePlansFixture itself so the many exact-total-count assertions elsewhere in
// this file (scanReadyPlans/renderReadyRoster CLI tests) don't have to know about a fixture
// member they never asked for.
function addSolMember(root) {
  const g = (...a) => fixtureGit(root, ...a);
  const readyDir = join(root, 'docs', 'superpowers', 'plans', 'ready');
  writeFileSync(
    join(readyDir, '102-SOL-DQ-alpha-member-three.md'),
    "---\nsummary: 'alpha three'\nexecModel: sol\n---\n\n# 102 alpha three\n",
  );
  g('add', '-A');
  g('commit', '-qm', 'add sol member');
}

// plan 3341 review (finding D, key c40606): a `103` member whose FILENAME carries a FABLE-
// segment but whose FRONTMATTER explicitly says `execModel: claude` — current metadata
// effectiveLane() must resolve per "frontmatter is truth", never per the filename. This is
// exactly the shape retired filename lint would flag on a real push; the fixture
// exists only to pin THIS view's read, not to claim the drift itself is a valid steady state.
function addFilenameFrontmatterDriftMember(root) {
  const g = (...a) => fixtureGit(root, ...a);
  const readyDir = join(root, 'docs', 'superpowers', 'plans', 'ready');
  writeFileSync(
    join(readyDir, '103-FABLE-DQ-alpha-member-four.md'),
    "---\nsummary: 'alpha four'\nexecModel: claude\n---\n\n# 103 alpha four\n",
  );
  g('add', '-A');
  g('commit', '-qm', 'add drifted member');
}

// plan 3341 delta-review follow-up (key 2740d4): a member per LANE_SEGMENTS row whose
// filename carries the marker but whose frontmatter carries NO execModel key at all — the
// only shape that actually exercises effectiveLane's filename-segment FALLBACK. Every
// pre-existing fixture (101, 102, 103 above) sets a matching (or deliberately conflicting)
// execModel in frontmatter too, so `raw !== ''` short-circuits before the fallback code ever
// runs — the fallback branch this finding fixed had ZERO coverage before this. Ids start at
// 110 to stay clear of every other fixture id in this file; built from LANE_SEGMENTS' own
// `marker`/`lane` fields, never a hardcoded 'FABLE-'/'SOL-' pair, so a future third
// segment-bearing lane is covered here with no test-file edit.
function addSegmentOnlyMembers(root) {
  const g = (...a) => fixtureGit(root, ...a);
  const readyDir = join(root, 'docs', 'superpowers', 'plans', 'ready');
  const ids = [];
  LANE_SEGMENTS.forEach(({ lane, marker }, i) => {
    const id = String(110 + i);
    ids.push({ id, lane });
    writeFileSync(
      join(readyDir, `${id}-${marker}DQ-segment-only-${lane}.md`),
      `---\nsummary: 'segment-only ${lane}'\n---\n\n# ${id} segment-only ${lane}\n`,
    );
  });
  g('add', '-A');
  g('commit', '-qm', 'add segment-only members (no frontmatter execModel)');
  return ids;
}

// A theme carrying HTML-unsafe characters, to prove --html escapes roster
// text (plan 1430 Task B) rather than injecting it verbatim.
const FIXTURE_WITH_SCRIPT = FIXTURE_WITH_DEPS.replace(
  'Alpha theme.',
  'Alpha theme <script>alert(1)</script> & "quoted".',
);

// Builds on makePlansFixture, additionally writing the roster md at either
// the NEW canonical path, the LEGACY path, or neither (`where: null`), for
// CLI-level (subprocess) tests of path resolution + the --html renderer.
function makeRosterFixture({ where = 'new', content = FIXTURE_WITH_SCRIPT } = {}) {
  const root = makePlansFixture();
  if (where) {
    const dir =
      where === 'new'
        ? join(root, 'docs', 'superpowers', 'batches')
        : join(root, 'docs', 'handoff', 'batches');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'proposed.md'), content);
    execFileSync('git', ['-C', root, 'add', '-A']);
    fixtureGit(root, 'commit', '-qm', 'add roster');
  }
  return root;
}

test('parseBatchesTable extracts slug/lane/members/theme rows', () => {
  const rows = parseBatchesTable(FIXTURE_WITH_DEPS);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], {
    slug: 'batch-alpha',
    lane: '🟩',
    members: ['100', '101'],
    theme: 'Alpha theme.',
  });
  assert.deepEqual(rows[1], {
    slug: 'batch-beta',
    lane: '🟥',
    members: ['200', '201'],
    theme: 'Beta theme.',
  });
});

test('parseFableLane / parseNotBatched read the informational bullet sections', () => {
  assert.equal(parseFableLane(FIXTURE_WITH_DEPS).length, 1);
  assert.match(parseFableLane(FIXTURE_WITH_DEPS)[0], /^`300`/);
  assert.equal(parseNotBatched(FIXTURE_WITH_DEPS).length, 1);
  assert.match(parseNotBatched(FIXTURE_WITH_DEPS)[0], /^`400`/);
});

test('parseDependenciesBlock parses edges, a reason suffix, skips comments and junk', () => {
  const edges = parseDependenciesBlock(FIXTURE_WITH_DEPS);
  assert.deepEqual(edges, [
    { left: '100', relation: 'blocked-by', right: '200', reason: '' },
    {
      left: 'batch-alpha',
      relation: 'overlaps',
      right: 'batch-beta',
      reason: 'record-034 shard collision',
    },
    { left: '101', relation: 'order-after', right: '999', reason: '' },
  ]);
});

test('parseDependenciesBlock degrades gracefully with no ## Dependencies heading', () => {
  assert.deepEqual(parseDependenciesBlock(FIXTURE_NO_DEPS), []);
  assert.deepEqual(parseDependenciesBlock(''), []);
  assert.deepEqual(parseDependenciesBlock('# just a title, no sections at all'), []);
});

// The live fence hazard (plan 2052 R1): docs/superpowers/batches/dependencies.md's real
// ```dependencies fence LEADS with a "# Reconciled …" board-pass comment line before any
// edges — a level-aware scan without fence-awareness would read that comment as an H1
// terminator and truncate the section before the fence (and every edge in it) is ever
// reached. This fixture reproduces that exact shape, plus a trailing section to prove the
// bound still lands correctly on the REAL next heading, not the in-fence one.
test('parseDependenciesBlock: a leading "# Reconciled …" comment inside the fence does not truncate it (dependencies.md fence hazard)', () => {
  const withLeadingComment = `## Dependencies

\`\`\`dependencies
# Reconciled 2026-07-19 board-pass — nine plans swept, verdicts below.
100 blocked-by 200
101 order-after 999
\`\`\`

## Next section

unrelated trailing content
`;
  assert.deepEqual(parseDependenciesBlock(withLeadingComment), [
    { left: '100', relation: 'blocked-by', right: '200', reason: '' },
    { left: '101', relation: 'order-after', right: '999', reason: '' },
  ]);
});

test('parseProposedMd composes all four sections; deps empty when absent', () => {
  const withDeps = parseProposedMd(FIXTURE_WITH_DEPS);
  assert.equal(withDeps.batches.length, 2);
  assert.equal(withDeps.dependencies.length, 3);

  const noDeps = parseProposedMd(FIXTURE_NO_DEPS);
  assert.equal(noDeps.batches.length, 2); // batches table unaffected by the absent section
  assert.deepEqual(noDeps.dependencies, []);
});

test('depsForBatch matches edges touching the slug OR any member id, on either side', () => {
  const deps = parseDependenciesBlock(FIXTURE_WITH_DEPS);
  const alpha = { slug: 'batch-alpha', members: ['100', '101'] };
  const beta = { slug: 'batch-beta', members: ['200', '201'] };
  assert.equal(depsForBatch(deps, alpha).length, 3); // 100-blocked-by-200, overlaps, 101-order-after
  assert.equal(depsForBatch(deps, beta).length, 2); // 100-blocked-by-200 (right side), overlaps
});

test('renderDepsCell renders "—" for no edges, else joined edge text with reasons', () => {
  assert.equal(renderDepsCell([]), '—');
  assert.equal(
    renderDepsCell([{ left: '1373', relation: 'blocked-by', right: '1371', reason: '' }]),
    '1373 blocked-by 1371',
  );
  assert.equal(
    renderDepsCell([
      { left: 'a', relation: 'overlaps', right: 'b', reason: 'record-034' },
      { left: 'c', relation: 'order-after', right: 'd', reason: '' },
    ]),
    'a overlaps b (record-034); c order-after d',
  );
});

test('findMemberPlan (plan 4551): an unstamped member reads as the claude lane', (t) => {
  const root = makePlansFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const m = findMemberPlan(root, '100');
  assert.equal(m.found, true);
  assert.equal(m.folder, 'ready');
  assert.equal(m.execModel, 'claude');
  assert.equal(modelIcon(m), '🟣');
});

test('findMemberPlan (plan 4551): a current claude stamp + legacy FABLE- filename reads as claude', (t) => {
  const root = makePlansFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const m = findMemberPlan(root, '101');
  assert.equal(m.found, true);
  assert.equal(m.folder, 'ready');
  assert.equal(m.execModel, 'claude');
  assert.equal(m.gateExecModel, 'claude', 'the gate read keeps the raw stamp');
  assert.equal(modelIcon(m), '🟣');
});

// plan 3341: sol via frontmatter + SOL- filename segment, mirroring the fable case above.
test('findMemberPlan: sol via frontmatter + SOL- filename segment', (t) => {
  const root = makePlansFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  addSolMember(root);
  const m = findMemberPlan(root, '102');
  assert.equal(m.found, true);
  assert.equal(m.folder, 'ready');
  assert.equal(m.execModel, 'sol');
  assert.equal(modelIcon(m), '🔶');
});

// Explicit current frontmatter wins over the historical filename marker.
test('findMemberPlan: an explicit frontmatter execModel is read, a FABLE- segment beside it is display only', (t) => {
  const root = makePlansFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  addFilenameFrontmatterDriftMember(root);
  const m = findMemberPlan(root, '103');
  assert.equal(m.found, true);
  assert.equal(m.execModel, 'claude');
  assert.equal(m.gateExecModel, 'claude');
  assert.equal(modelIcon(m), '🟣');
});

// Plan 5395: missing frontmatter uses the default lane even on a marked basename.
test('findMemberPlan: legacy markers never supply the lane when frontmatter carries no execModel', (t) => {
  const root = makePlansFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ids = addSegmentOnlyMembers(root);
  assert.ok(ids.length >= 2, 'expected at least fable/sol rows to exercise this');
  for (const { id } of ids) {
    const m = findMemberPlan(root, id);
    assert.equal(m.found, true, `member ${id} not found`);
    assert.equal(
      m.execModel,
      'claude',
      `member ${id} (marker-only, no frontmatter execModel) should resolve to the default lane`,
    );
  }
});

test('findMemberPlan: drifted into in-progress/ is still found, just not ready/', (t) => {
  const root = makePlansFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const m = findMemberPlan(root, '200');
  assert.equal(m.found, true);
  assert.equal(m.folder, 'in-progress');
});

test('findMemberPlan: not found (no matching file anywhere)', (t) => {
  const root = makePlansFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const m = findMemberPlan(root, '201');
  assert.equal(m.found, false);
  assert.equal(m.folder, null);
  assert.equal(modelIcon(m), '❓');
});

// plan 2556: the lane is never a WARNING. `flagged` is drift only (counted in "(N flagged ⚠)");
// The lane axis is the separate `✖ refused` cell; the current Claude alpha row is clean.
test('annotateBatch (plan 4551): an unstamped + claude pair is one claude-lane train; a drifted member is the warning', (t) => {
  const root = makePlansFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const deps = parseDependenciesBlock(FIXTURE_WITH_DEPS);
  const [alphaRow, betaRow] = parseBatchesTable(FIXTURE_WITH_DEPS);

  const alpha = annotateBatch(root, alphaRow, deps);
  assert.deepEqual(alpha.driftIds, []); // both 100 and 101 sit in ready/
  assert.equal(alpha.flagged, false);
  assert.equal(alpha.batchEligible, true);
  assert.equal(renderFlagCell(alpha), '—');
  assert.equal('nonSonnetIds' in alpha, false, 'no retired lane-label field');

  const beta = annotateBatch(root, betaRow, deps);
  assert.deepEqual(beta.driftIds, ['200', '201']); // in-progress/ + not-found
  assert.equal(beta.flagged, true);
  assert.equal(renderFlagCell(beta), '⚠ drift(200,201)');
});

// The roster applies the claim gate’s known/batchable rule, including mixed and Sol trains.
function addReadyMember(root, id, lane) {
  const g = (...a) => fixtureGit(root, ...a);
  const readyDir = join(root, 'docs', 'superpowers', 'plans', 'ready');
  const seg = lane === 'fable' ? 'FABLE-' : '';
  const fm = lane === null ? '' : `execModel: ${lane}\n`;
  writeFileSync(
    join(readyDir, `${id}-${seg}DQ-extra-member.md`),
    `---\nsummary: 'extra ${id}'\n${fm}---\n\n# ${id} extra\n`,
  );
  g('add', '-A');
  g('commit', '-qm', `add ${lane} member ${id}`);
}

test('plan 4339: a retired fable member refuses the batch', (t) => {
  const root = makePlansFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  addReadyMember(root, '104', 'fable');
  const row = annotateBatch(root, { slug: 'batch-fable', members: ['101', '104'], theme: 'F' }, []);
  assert.equal(row.batchEligible, false);
  assert.match(row.batchRefusal, /non-batchable lane/);
  assert.match(renderFlagCell(row), /refused/);
});

test('plan 4339: a retired sonnet member refuses the batch', (t) => {
  const root = makePlansFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  addReadyMember(root, '105', 'sonnet');
  const row = annotateBatch(root, { slug: 'batch-s', members: ['100', '105'], theme: 'S' }, []);
  assert.equal(row.batchEligible, false);
  assert.match(row.batchRefusal, /non-batchable lane/);
  assert.match(renderFlagCell(row), /refused/);
});

// Retired stamps refuse a mixed roster even beside valid and absent current stamps.
test('plan 4551: a batch mixing sonnet, fable, claude and unstamped members is refused for retired lanes', (t) => {
  const root = makePlansFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  addReadyMember(root, '104', 'fable');
  addReadyMember(root, '105', 'sonnet');
  addReadyMember(root, '108', 'claude');
  addReadyMember(root, '109', null);
  const row = annotateBatch(
    root,
    { slug: 'batch-mixed', members: ['104', '105', '108', '109'], theme: 'M' },
    [],
  );
  assert.equal(row.batchEligible, false);
  assert.match(row.batchRefusal, /non-batchable lane/);
  assert.match(renderFlagCell(row), /refused/);
  assert.deepEqual(
    row.memberInfo.map((m) => m.execModel),
    [null, null, 'claude', 'claude'],
  );
});

test('plan 5451: a mixed batch is eligible', (t) => {
  const root = makePlansFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  addSolMember(root);
  const row = annotateBatch(root, { slug: 'batch-sol', members: ['100', '102'], theme: 'G' }, []);
  assert.equal(row.batchEligible, true);
  assert.equal(row.batchRefusal, null);
  assert.equal(renderFlagCell(row), '—');
});

// plan 4339 review: the roster reads each member's lane the way the CLAIM GATE does (frontmatter
// `execModel`, absent = claude since plan 4551), so an unrecognized value can never read as
// eligible when `claim-plan.mjs batch` would refuse the train.
function addRawReadyMember(root, id, basename, fm) {
  const g = (...a) => fixtureGit(root, ...a);
  const readyDir = join(root, 'docs', 'superpowers', 'plans', 'ready');
  writeFileSync(
    join(readyDir, `${id}-${basename}.md`),
    `---\nsummary: 'raw ${id}'\n${fm}---\n\n# ${id}\n`,
  );
  g('add', '-A');
  g('commit', '-qm', `add raw member ${id}`);
}

test('plan 4339 review: an unrecognized execModel is refused, not silently dropped', (t) => {
  const root = makePlansFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  addRawReadyMember(root, '106', 'DQ-typo-member', 'execModel: fabel\n');
  const row = annotateBatch(root, { slug: 'batch-typo', members: ['101', '106'], theme: 'T' }, []);
  assert.equal(row.batchEligible, false);
  assert.match(row.batchRefusal, /106=fabel/);
});

test('plan 4339 review: a filename-only FABLE- member reads as claude, like the claim gate (plan 4551)', (t) => {
  const root = makePlansFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  addRawReadyMember(root, '107', 'FABLE-DQ-unstamped-member', '');
  const row = annotateBatch(root, { slug: 'batch-fn', members: ['101', '107'], theme: 'N' }, []);
  assert.equal(row.batchEligible, true);
  assert.equal(row.batchRefusal, null);
});

// Both axes at once: a refused batch that has ALSO drifted shows the refusal AND the drift flag,
// in that order.
test('renderFlagCell: a refused batch that has ALSO drifted shows both, refusal first', () => {
  const row = { batchRefusal: 'non-batchable lane: 102=typo', driftIds: ['200'] };
  assert.equal(renderFlagCell(row), '✖ refused(non-batchable lane: 102=typo) ⚠ drift(200)');
});

test('renderFlagCell returns "—" when nothing is flagged', () => {
  const clean = { batchRefusal: null, driftIds: [] };
  assert.equal(renderFlagCell(clean), '—');
});

test('dispWidth counts an emoji/warning glyph as 2 cells, ascii as 1', () => {
  assert.equal(dispWidth('abc'), 3);
  assert.equal(dispWidth('🟢'), 2);
  assert.equal(dispWidth('🟢 🟣'), 5); // 2 + 1 + 2
});

// Review fix D (plan 1373): ⚠ (U+26A0) and ❓ (U+2753) are BMP, not astral —
// codePointAt(0) < 0x1f000 for both, so the old range-only check missed them
// and flagged rows misaligned. They must count as width 2 like the astral
// lane/model markers.
test('dispWidth: ⚠ and ❓ (BMP, not astral) count as width 2, same as astral markers', () => {
  // sanity: both really are BMP codepoints (< 0x1f000) — the range check alone
  // would treat them as width 1 without the explicit WIDE_BMP_GLYPHS set.
  assert.ok('⚠'.codePointAt(0) < 0x1f000 && '❓'.codePointAt(0) < 0x1f000);
  assert.equal(dispWidth('⚠'), 2);
  assert.equal(dispWidth('❓'), 2);
  assert.equal(dispWidth('⚠ drift(101)'), 2 + ' drift(101)'.length);
});

test('renderTable stays box-aligned end to end (full fixture, graceful no-deps path)', (t) => {
  const root = makePlansFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const parsed = parseProposedMd(FIXTURE_NO_DEPS); // the degrade path: no ## Dependencies at all
  const rows = parsed.batches.map((b) => annotateBatch(root, b, parsed.dependencies));
  assert.equal(rows.length, 2);

  const out = renderTable(rows);
  const lines = out.split('\n');
  // top border, header, separator, 2 data rows, bottom border
  assert.equal(lines.length, 6);
  assert.match(lines[1], /Batch slug/);
  assert.match(lines[1], /Model/);
  assert.match(lines[1], /Dependencies/);
  assert.match(lines[1], /Flag/);
  // deps column degrades to "—" everywhere when no Dependencies block exists
  assert.match(lines[3], /—/);
  assert.match(lines[4], /—/);
  // flags still fire off the live plan-folder scan even with no deps block. plan 4551: the
  // alpha row (unstamped + claude) is one claude-lane train, so its Flag cell is clean.
  assert.match(lines[3], /🟣 🟣/);
  assert.doesNotMatch(lines[3], /fable|refused/);
  assert.match(lines[4], /⚠ drift\(200,201\)/);
  // NOTE: box-alignment itself is NOT re-checked here via `dispWidth(line)` —
  // measuring the rendered output with the SAME function that produced it is
  // self-referential (a dispWidth regression that undercounts a glyph would
  // undercount it identically on both the padding side and this check, so
  // the two would still "agree" even though the box visually misaligns in a
  // real terminal). See the dedicated ground-truth test below instead.
});

// Ground-truth box-alignment test (review fix F, plan 1373): the expected
// string below was generated from an INDEPENDENT reference dispWidth
// implementation (not batches-view.mjs's own), then pasted in as a literal —
// it can never silently agree with a regression in the module's dispWidth,
// unlike a check that re-measures the module's own output with itself. The
// 'b' row's Flag cell carries ⚠ (the exact BMP glyph the bug undercounted),
// which is also the column's widest cell — a regression there shows up as
// the Flag column's border shrinking by one dash and the ⚠ row's trailing
// `│` no longer lining up with the row above/below it.
test('renderTable: box alignment matches an independently-computed ground truth (⚠ in Flag)', () => {
  const rowA = {
    slug: 'a',
    lane: 'L',
    members: ['1'],
    memberInfo: [{ found: true, execModel: 'claude' }],
    deps: [],
    driftIds: [],
  };
  const rowB = {
    slug: 'b',
    lane: 'L',
    members: ['2'],
    memberInfo: [{ found: true, execModel: 'claude' }],
    deps: [],
    driftIds: ['2'], // ⇒ renderFlagCell(rowB) === '⚠ drift(2)'
  };
  const expected = [
    '┌────────────┬──────┬─────────┬───────┬──────────────┬─────────────┐',
    '│ Batch slug │ Lane │ Members │ Model │ Dependencies │ Flag        │',
    '├────────────┼──────┼─────────┼───────┼──────────────┼─────────────┤',
    '│ a          │ L    │ 1       │ 🟣    │ —            │ —           │',
    '│ b          │ L    │ 2       │ 🟣    │ —            │ ⚠ drift(2) │',
    '└────────────┴──────┴─────────┴───────┴──────────────┴─────────────┘',
  ].join('\n');
  assert.equal(renderTable([rowA, rowB]), expected);
});

test('renderTable handles an empty row set without crashing', () => {
  const out = renderTable([]);
  assert.match(out, /Batch slug/);
});

// ── Path resolution (plan 1430: roster moved to docs/superpowers/batches/) ──

test('resolveProposedPath: new path wins when both new and legacy exist', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'batches-view-paths-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const newDir = join(root, 'docs', 'superpowers', 'batches');
  const legacyDir = join(root, 'docs', 'handoff', 'batches');
  mkdirSync(newDir, { recursive: true });
  mkdirSync(legacyDir, { recursive: true });
  writeFileSync(join(newDir, 'proposed.md'), 'new content');
  writeFileSync(join(legacyDir, 'proposed.md'), 'legacy content');

  const resolved = resolveProposedPath(root);
  assert.equal(resolved.legacy, false);
  assert.equal(resolved.path, join(newDir, 'proposed.md'));
});

test('resolveProposedPath: falls back to legacy path when only it exists', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'batches-view-paths-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const legacyDir = join(root, 'docs', 'handoff', 'batches');
  mkdirSync(legacyDir, { recursive: true });
  writeFileSync(join(legacyDir, 'proposed.md'), 'legacy content');

  const resolved = resolveProposedPath(root);
  assert.equal(resolved.legacy, true);
  assert.equal(resolved.path, join(legacyDir, 'proposed.md'));
});

test('resolveProposedPath: neither path exists', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'batches-view-paths-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const resolved = resolveProposedPath(root);
  assert.equal(resolved.path, null);
  assert.equal(resolved.legacy, false);
});

test('legacyDeprecationMessage names both the legacy AND new path', () => {
  const msg = legacyDeprecationMessage();
  assert.match(msg, /docs\/handoff\/batches\/proposed\.md/);
  assert.match(msg, /docs\/superpowers\/batches\/proposed\.md/);
});

test('CLI: reads the NEW path silently (no deprecation warning on stderr)', (t) => {
  const root = makeRosterFixture({ where: 'new' });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const out = execFileSync('node', [SCRIPT_PATH], { cwd: root, encoding: 'utf8' });
  assert.match(out, /batch-alpha/);
  assert.doesNotMatch(out, /reading legacy/);
});

test('CLI: falls back to the LEGACY path and warns on stderr, still renders', (t) => {
  const root = makeRosterFixture({ where: 'legacy' });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const res = spawnSync('node', [SCRIPT_PATH], { cwd: root, encoding: 'utf8' });
  assert.match(res.stdout, /batch-alpha/);
  assert.match(res.stderr, /reading legacy docs\/handoff\/batches\/proposed\.md/);
  assert.match(res.stderr, /docs\/superpowers\/batches\/proposed\.md \(plan 1430\)/);
});

test('CLI: both paths missing — message names the NEW path', (t) => {
  const root = makeRosterFixture({ where: null });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const out = execFileSync('node', [SCRIPT_PATH], { cwd: root, encoding: 'utf8' });
  assert.match(out, /no docs\/superpowers\/batches\/proposed\.md found/);
});

// ── --html mode (plan 1430 Task B) ──────────────────────────────────────────

// F8: escapeHtml is now the canonical scripts/lib/decision-dossier/inline.mjs helper
// (re-exported from batches-view.mjs), whose escape set is `&<>"` only — no single
// quote, since every attribute this module interpolates escaped data into is
// double-quoted (verified above the HTML_STYLE block in batches-view.mjs).
test('escapeHtml escapes the four HTML-significant characters (canonical set: & < > ")', () => {
  assert.equal(
    escapeHtml(`<script>alert('x')</script> & "y"`),
    `&lt;script&gt;alert('x')&lt;/script&gt; &amp; &quot;y&quot;`,
  );
});

test('renderRosterHtml escapes roster-sourced text and includes every batch/member', () => {
  const parsed = parseProposedMd(FIXTURE_WITH_SCRIPT);
  const rows = parsed.batches.map((b) => ({
    ...b,
    memberInfo: b.members.map(() => ({ found: true, execModel: 'claude' })),
    driftIds: [],
    deps: [],
    flagged: false,
  }));
  const html = renderRosterHtml({
    rows,
    parsed,
    sourceRel: 'docs/superpowers/batches/proposed.md',
    generatedAt: new Date('2026-07-05T00:00:00Z'),
  });
  // every batch slug + member id present
  assert.match(html, /batch-alpha/);
  assert.match(html, /batch-beta/);
  for (const id of ['100', '101', '200', '201']) assert.match(html, new RegExp(id));
  // the raw script tag must never appear unescaped
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /&amp; &quot;quoted&quot;/);
  // Fable lane / Not batched / Dependencies sections present
  assert.match(html, /300/);
  assert.match(html, /400/);
  assert.match(html, /order-after/);
});

// F4: renderBatchCardHtml's `<h3>${row.lane} ...` interpolated the roster's lane cell
// raw (every other field was escaped). Lane comes straight from the `| Lane |` column
// of the roster table, which a malformed/hand-edited proposed.md could carry HTML in.
test('renderRosterHtml escapes the lane cell (F4 — was interpolated unescaped in the card <h3>)', () => {
  const rows = [
    {
      slug: 'batch-xss',
      lane: '<script>alert(2)</script>',
      members: ['999'],
      theme: 'x',
      memberInfo: [{ found: true, execModel: 'claude' }],
      driftIds: [],
      deps: [],
      flagged: false,
    },
  ];
  const parsed = { fableLane: [], notBatched: [], dependencies: [] };
  const html = renderRosterHtml({
    rows,
    parsed,
    sourceRel: 'docs/superpowers/batches/proposed.md',
    generatedAt: new Date('2026-07-05T00:00:00Z'),
  });
  assert.doesNotMatch(html, /<script>alert\(2\)<\/script>/);
  assert.match(html, /&lt;script&gt;alert\(2\)&lt;\/script&gt;/);
});

test('CLI --html: writes the default .scratch/batches-view.html with every batch/member', (t) => {
  const root = makeRosterFixture({ where: 'new' });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const out = execFileSync('node', [SCRIPT_PATH, '--html'], { cwd: root, encoding: 'utf8' }).trim();
  const expectedPath = join(root, '.scratch', 'batches-view.html');
  assert.equal(out, expectedPath);
  assert.ok(existsSync(expectedPath));
  const html = readFileSync(expectedPath, 'utf8');
  assert.match(html, /batch-alpha/);
  assert.match(html, /batch-beta/);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script>alert/);
});

test('CLI --html <outPath>: an explicit outPath overrides the default', (t) => {
  const root = makeRosterFixture({ where: 'new' });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const explicit = join(root, 'custom-dir', 'roster.html');
  const out = execFileSync('node', [SCRIPT_PATH, '--html', explicit], {
    cwd: root,
    encoding: 'utf8',
  }).trim();
  assert.equal(out, explicit);
  assert.ok(existsSync(explicit));
  assert.ok(!existsSync(join(root, '.scratch', 'batches-view.html')));
});

test('CLI text mode output is unchanged when --html is not passed', (t) => {
  const root = makeRosterFixture({ where: 'new' });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const out = execFileSync('node', [SCRIPT_PATH], { cwd: root, encoding: 'utf8' });
  assert.match(out, /Proposed batches: 2/);
  assert.match(out, /┌/); // the box-drawn table, not HTML
  assert.doesNotMatch(out, /<html/);
});

// ── Ready-plan roster: category + title + cost (plan 1496) ──────────────────

test('parsePlanBasename: id + category, FABLE- segment skipped, junk degrades to "?"', () => {
  assert.deepEqual(parsePlanBasename('1450-UI-wire-fracture.md'), {
    id: '1450',
    category: 'UI',
    rest: 'wire-fracture',
  });
  // FABLE- is a model segment, not the category
  assert.deepEqual(parsePlanBasename('1015-FABLE-DQ-stockholm-sweep.md'), {
    id: '1015',
    category: 'DQ',
    rest: 'stockholm-sweep',
  });
  // plan 3341: SOL- is also a model segment, not the category — before the fix this parsed as
  // category 'SOL', rest 'DQ-stockholm-sweep' (a bogus category, real one swallowed into rest).
  assert.deepEqual(parsePlanBasename('1015-SOL-DQ-stockholm-sweep.md'), {
    id: '1015',
    category: 'DQ',
    rest: 'stockholm-sweep',
  });
  assert.deepEqual(parsePlanBasename('1386-P07-avmaskning.md'), {
    id: '1386',
    category: 'P07',
    rest: 'avmaskning',
  });
  const junk = parsePlanBasename('README.md');
  assert.equal(junk.id, null);
  assert.equal(junk.category, '?');
});

// (H1 extraction reuses readH1 from build-index-lib.mjs — covered by the
// scanReadyPlans test below and build-index-lib's own tests.)

test('extractCostLine strips blockquote/bold/emoji/label decoration', () => {
  const content = [
    '# Title',
    '',
    '> 🟩 **SEED-WRITE: NO.**',
    '',
    '> 💰 **Cost forecast:** ~$8–12 (dir audit). Spend approved.',
    '',
    'body',
  ].join('\n');
  assert.equal(extractCostLine(content), '~$8–12 (dir audit). Spend approved.');
  // label variant with a parenthetical, matched case-insensitively on the words
  assert.equal(
    extractCostLine('> 💰 **Cost forecast (per pass):** ~$8-10 expected.'),
    '~$8-10 expected.',
  );
  assert.equal(extractCostLine('# no banner here'), null);
});

test('truncateText: pass-through under max, ellipsis at max', () => {
  assert.equal(truncateText('short', 10), 'short');
  assert.equal(truncateText('abcdefghij', 5), 'abcd…');
  // codepoint-aware: an astral emoji at the cut must survive whole, never a
  // lone surrogate (review 1496 finding 3)
  assert.equal(truncateText('🟢🟢🟢', 2), '🟢…');
  assert.doesNotMatch(truncateText('ab🟢cd', 4), /[\uD800-\uDBFF]$|^[\uDC00-\uDFFF]/);
});

test('scanReadyPlans: ready/ only, sorted by id, model + title/cost fallbacks', (t) => {
  const root = makePlansFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const entries = scanReadyPlans(root);
  // 200 (in-progress/) excluded; 100 + 101 (ready/) in id order
  assert.deepEqual(
    entries.map((e) => e.id),
    ['100', '101'],
  );
  assert.equal(entries[0].category, 'DQ');
  assert.equal(entries[0].execModel, 'claude'); // unstamped reads as claude (plan 4551)
  assert.equal(entries[1].execModel, 'claude'); // current Claude stamp + historical FABLE- segment
  assert.equal(entries[0].title, '100 alpha one'); // H1 present in the fixture
  assert.equal(entries[0].cost, null); // fixture plans carry no 💰 banner
});

// plan 3341: a sol member's execModel resolves through the same shared table as fable's —
// added via addSolMember (not the shared makePlansFixture) so this stays the only
// scanReadyPlans test that knows about a third ready/ member.
test('plan 3341: scanReadyPlans resolves a sol member via frontmatter + SOL- segment, real category', (t) => {
  const root = makePlansFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  addSolMember(root);
  const entries = scanReadyPlans(root);
  // sorted by id ascending: 100, 101, 102 — asserted positionally now that parsePlanBasename's
  // SOL- fix means the category is no longer swallowed/mislabelled.
  assert.deepEqual(
    entries.map((e) => e.id),
    ['100', '101', '102'],
  );
  assert.equal(entries[2].execModel, 'sol');
  assert.equal(entries[2].category, 'DQ', 'the real category, not the bogus "SOL" bucket');
});

test('groupReadyPlans orders groups biggest-first, ties alphabetical', () => {
  const e = (id, category) => ({ id, category });
  const groups = groupReadyPlans([e('1', 'UI'), e('2', 'DQ'), e('3', 'DQ'), e('4', 'Infra')]);
  assert.deepEqual(
    groups.map((g) => g.category),
    ['DQ', 'Infra', 'UI'],
  );
  assert.equal(groups[0].entries.length, 2);
});

test('batchMembershipMap maps each member id to its first batch slug', () => {
  const map = batchMembershipMap([
    { slug: 'batch-a', members: ['100', '101'] },
    { slug: 'batch-b', members: ['101', '200'] }, // 101 already claimed by batch-a
  ]);
  assert.equal(map.get('100'), 'batch-a');
  assert.equal(map.get('101'), 'batch-a');
  assert.equal(map.get('200'), 'batch-b');
});

test('renderReadyRoster: grouped lines, claude icon, no-💰 fallback, [in batch] annotation', () => {
  const entries = [
    { id: '100', category: 'DQ', execModel: 'claude', title: 'Fix the thing', cost: '$0 LLM.' },
    { id: '101', category: 'DQ', execModel: 'claude', title: 'Big sweep', cost: null },
    { id: '300', category: 'UI', execModel: 'claude', title: 'Polish', cost: '<$2.' },
  ];
  const out = renderReadyRoster(entries, new Map([['100', 'batch-a']]));
  // plan 4551: the header carries no lane tally (coord/skills/batches/SKILL.md's documented shape).
  assert.match(
    out,
    /^Ready plans by category \(3 total; cost = spend beyond the executing session\):$/m,
  );
  assert.match(out, /^ {2}DQ \(2\):$/m);
  assert.match(out, /^ {4}100 🟣 Fix the thing — \$0 LLM\. \[in batch-a\]$/m);
  assert.match(out, /^ {4}101 🟣 Big sweep — no 💰 line$/m);
  assert.match(out, /^ {2}UI \(1\):$/m);
  assert.equal(renderReadyRoster([]), 'Ready plans: none in ready/.');
});

// plan 3341: a `sol` entry carries its own icon on its own line.
test('plan 3341: renderReadyRoster renders a sol entry with its own 🔶 icon', () => {
  const entries = [
    { id: '100', category: 'DQ', execModel: 'claude', title: 'Fix the thing', cost: '$0 LLM.' },
    { id: '102', category: 'DQ', execModel: 'sol', title: 'Sol job', cost: null },
  ];
  const out = renderReadyRoster(entries);
  assert.match(out, /Ready plans by category \(2 total; /);
  assert.match(out, /^ {4}102 🔶 Sol job — no 💰 line$/m);
  assert.doesNotMatch(out, /fable|sonnet|🟢/);
});

test('CLI text mode appends the ready roster section', (t) => {
  const root = makeRosterFixture({ where: 'new' });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const out = execFileSync('node', [SCRIPT_PATH], { cwd: root, encoding: 'utf8' });
  assert.match(out, /Ready plans by category \(2 total; /);
  assert.match(out, /100 🟣 100 alpha one — no 💰 line \[in batch-alpha\]/);
  assert.match(out, /101 🟣 101 alpha two — no 💰 line \[in batch-alpha\]/);
});

test('CLI: ready roster still prints when proposed.md is missing entirely', (t) => {
  const root = makeRosterFixture({ where: null });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const out = execFileSync('node', [SCRIPT_PATH], { cwd: root, encoding: 'utf8' });
  assert.match(out, /no docs\/superpowers\/batches\/proposed\.md found/);
  assert.match(out, /Ready plans by category \(2 total/);
});

test('renderRosterHtml: ready roster section present, escaped, defaults empty for old callers', () => {
  const parsed = { fableLane: [], notBatched: [], dependencies: [] };
  const base = {
    rows: [],
    parsed,
    sourceRel: 'docs/superpowers/batches/proposed.md',
    generatedAt: new Date('2026-07-06T00:00:00Z'),
  };
  // old call shape (no readyEntries) keeps working — section degrades to "None"
  assert.match(
    renderRosterHtml(base),
    /Ready plans by category<\/h2><p>None in <code>ready\/<\/code>/,
  );
  const html = renderRosterHtml({
    ...base,
    readyEntries: [
      {
        id: '9',
        category: 'DQ',
        execModel: 'claude',
        title: 'Title <script>alert(3)</script>',
        cost: null,
      },
    ],
    memberBatch: new Map([['9', 'batch-x']]),
  });
  assert.match(html, /DQ \(1\)/);
  assert.doesNotMatch(html, /<script>alert\(3\)<\/script>/);
  assert.match(html, /&lt;script&gt;alert\(3\)&lt;\/script&gt;/);
  assert.match(html, /\[in batch-x\]/);
});

// ── Batch-folder source (plan 1467) ─────────────────────────────────────────

// A minimal batch-folder tree: docs/superpowers/batches/<slug>/batch.md per batch,
// a global dependencies.md, and a README.md carrying the fable/not-batched prose.
function writeBatchFolder(
  root,
  slug,
  { lane, members, gate = 'null', status = 'proposed', theme },
) {
  const dir = join(root, 'docs', 'superpowers', 'batches', slug);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'batch.md'),
    [
      '---',
      `slug: ${slug}`,
      `lane: ${lane}`,
      `members: [${members.join(', ')}]`,
      `gate: ${gate}`,
      `status: ${status}`,
      '---',
      '',
      `# ${slug}`,
      '',
      theme,
      '',
    ].join('\n'),
  );
}

function makeFolderFixture() {
  const root = makePlansFixture();
  writeBatchFolder(root, 'batch-alpha', {
    lane: '🟩',
    members: ['100', '101'],
    theme: 'Alpha theme.',
  });
  writeBatchFolder(root, 'batch-beta', {
    lane: '🟥',
    members: ['200', '201'],
    theme: 'Beta theme.',
  });
  // a GATED batch (a blocker in `gate:`) — must render in the table too (plan 1467 acceptance)
  writeBatchFolder(root, 'batch-gated', {
    lane: '🟥',
    members: ['200'],
    gate: 'plan 999 lands',
    theme: 'Gated theme.',
  });
  // a CLAIMED batch — lifecycle history, NOT part of the claimable roster table
  writeBatchFolder(root, 'batch-claimed', {
    lane: '🟩',
    members: ['100'],
    status: 'claimed',
    theme: 'Claimed theme.',
  });
  const batchesDir = join(root, 'docs', 'superpowers', 'batches');
  writeFileSync(
    join(batchesDir, 'dependencies.md'),
    '## Dependencies\n\n```dependencies\n100 blocked-by 200\nbatch-alpha overlaps batch-beta : record-034\n```\n',
  );
  writeFileSync(
    join(batchesDir, 'README.md'),
    '# Batches\n\n## Fable lane\n\n- `300` runs via orchestrated-execution.\n\n## Not batched\n\n- `400` — run solo.\n',
  );
  return root;
}

test('loadBatchFolders: one row per batch.md, gate/status carried, archive/ skipped', (t) => {
  const root = makeFolderFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // a reserved archive/ dir must never surface as a batch
  mkdirSync(join(root, 'docs', 'superpowers', 'batches', 'archive', 'old'), { recursive: true });
  const rows = loadBatchFolders(root);
  const bySlug = Object.fromEntries(rows.map((r) => [r.slug, r]));
  assert.deepEqual(Object.keys(bySlug).sort(), [
    'batch-alpha',
    'batch-beta',
    'batch-claimed',
    'batch-gated',
  ]);
  assert.deepEqual(bySlug['batch-alpha'].members, ['100', '101']);
  assert.equal(bySlug['batch-gated'].gate, 'plan 999 lands');
  assert.equal(bySlug['batch-claimed'].status, 'claimed');
  assert.equal(hasBatchFolders(root), true);
});

test('loadFolderRoster: only PROPOSED batches in the table; deps + fable/not-batched from neighbors', (t) => {
  const root = makeFolderFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const parsed = loadFolderRoster(root);
  // claimed batch excluded; proposed + gated included
  assert.deepEqual(parsed.batches.map((b) => b.slug).sort(), [
    'batch-alpha',
    'batch-beta',
    'batch-gated',
  ]);
  assert.equal(parsed.dependencies.length, 2);
  assert.equal(parsed.fableLane.length, 1);
  assert.match(parsed.fableLane[0], /^`300`/);
  assert.equal(parsed.notBatched.length, 1);
  assert.match(parsed.notBatched[0], /^`400`/);
});

test('resolveRoster: prefers the folder tree over a proposed.md fallback', (t) => {
  const root = makeFolderFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // also drop a proposed.md — the folder tree must win
  const batchesDir = join(root, 'docs', 'superpowers', 'batches');
  writeFileSync(join(batchesDir, 'proposed.md'), FIXTURE_WITH_DEPS);
  const roster = resolveRoster(root);
  assert.equal(roster.source, 'folders');
  assert.equal(roster.sourceRel, 'docs/superpowers/batches');
  assert.deepEqual(roster.parsed.batches.map((b) => b.slug).sort(), [
    'batch-alpha',
    'batch-beta',
    'batch-gated',
  ]);
});

test('resolveRoster: falls back to proposed.md when no batch folders exist', (t) => {
  const root = makeRosterFixture({ where: 'new', content: FIXTURE_WITH_DEPS });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const roster = resolveRoster(root);
  assert.equal(roster.source, 'proposed');
  assert.equal(roster.parsed.batches.length, 2);
});

test('renderFlagCell surfaces a gate note for a gated batch', () => {
  assert.equal(renderFlagCell({ driftIds: [], gate: 'plan 999 lands' }), '⛔ gate(plan 999 lands)');
  assert.equal(
    renderFlagCell({ driftIds: ['200'], gate: 'x lands' }),
    '⚠ drift(200) ⛔ gate(x lands)',
  );
});

test('annotateBatch carries the gate through so renderFlagCell can show it', (t) => {
  const root = makeFolderFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const gated = loadBatchFolders(root).find((b) => b.slug === 'batch-gated');
  const row = annotateBatch(root, gated, []);
  assert.equal(row.gate, 'plan 999 lands');
  assert.match(renderFlagCell(row), /⛔ gate\(plan 999 lands\)/);
});

test('legacyManifestSlugs lists grandfathered old-path manifests, [] when the dir is absent', (t) => {
  const root = makeFolderFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.deepEqual(legacyManifestSlugs(root), []);
  const legacyDir = join(root, 'docs', 'handoff', 'batches');
  mkdirSync(legacyDir, { recursive: true });
  writeFileSync(join(legacyDir, 'batch-old.json'), '{}');
  assert.deepEqual(legacyManifestSlugs(root), ['batch-old']);
});

test('CLI: renders proposed + gated batches from the folder tree, not proposed.md', (t) => {
  const root = makeFolderFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['-C', root, 'add', '-A']);
  fixtureGit(root, 'commit', '-qm', 'add batch folders');
  const out = execFileSync('node', [SCRIPT_PATH], { cwd: root, encoding: 'utf8' });
  assert.match(out, /Proposed batches: 3/);
  assert.match(out, /batch-alpha/);
  assert.match(out, /batch-gated/);
  assert.match(out, /⛔ gate\(plan 999 lands\)/);
  // claimed batch is lifecycle history, never in the claimable table
  assert.doesNotMatch(out, /batch-claimed/);
  // fable/not-batched prose from README.md
  assert.match(out, /orchestrated-execution/);
  // dependencies.md parsed (batch-alpha's edges resolve, not "no ## Dependencies block")
  assert.doesNotMatch(out, /no ## Dependencies block/);
});

// The summary carries no lane count; each member retains its lane icon.
// Until 2026-10-06 the line counted "(N 🟣 fable-lane)" / "(N 🔶 sol-lane)" rows.
test('CLI summary line: a Sol-bearing batch is eligible and retains member icons', (t) => {
  const root = makePlansFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  addSolMember(root);
  writeBatchFolder(root, 'batch-gamma', {
    lane: '🟩',
    members: ['100', '102'],
    theme: 'Gamma theme (sol-only).',
  });
  execFileSync('git', ['-C', root, 'add', '-A']);
  fixtureGit(root, 'commit', '-qm', 'add sol-only batch');
  const out = execFileSync('node', [SCRIPT_PATH], { cwd: root, encoding: 'utf8' });
  assert.match(out, /Proposed batches: 1\./);
  assert.doesNotMatch(out, /✖ refused/);
  assert.match(out, /🔶/);
  assert.doesNotMatch(out, /-lane\)/);
});

for (const members of [
  ['102', '103'],
  ['100', '102'],
  ['102', '100'],
]) {
  test(`Sol batch roster ${members.join('+')}: model and text/HTML agree`, (t) => {
    const root = makePlansFixture();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    addSolMember(root);
    addRawReadyMember(root, '103', 'SOL-Infra-second', 'execModel: sol\n');
    writeBatchFolder(root, 'batch-5451-roster', { lane: '🟩', members, theme: 'Shared lanes' });
    fixtureGit(root, 'add', '-A');
    fixtureGit(root, 'commit', '-qm', 'shared lane roster');
    const row = annotateBatch(
      root,
      { slug: 'batch-5451-roster', members, theme: 'Shared lanes' },
      [],
    );
    assert.equal(row.batchEligible, true);
    assert.equal(row.batchRefusal, null);
    assert.deepEqual(
      row.memberInfo.map((m) => m.execModel),
      members.map((id) => (id === '100' ? 'claude' : 'sol')),
    );
    for (const args of [[], ['--html']]) {
      const out = execFileSync(process.execPath, [SCRIPT_PATH, ...args], {
        cwd: root,
        encoding: 'utf8',
      });
      const rendered = args.length ? readFileSync(out.trim(), 'utf8') : out;
      assert.match(rendered, /🔶/);
      assert.doesNotMatch(rendered, /✖ refused/);
    }
  });
}
