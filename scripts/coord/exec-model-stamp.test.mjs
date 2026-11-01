import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  assertStampableStatus,
  categoryCarriesFableSegment,
  categoryCarriesSolSegment,
  stripSolSegment,
  stripExecModelSegment,
  ensureExecModelForCategory,
  ensureExecModelForExemptMechanical,
  EXEMPT_MECHANICAL_DEFAULT_LANE,
} from './exec-model-stamp.mjs';
import { KNOWN_EXEC_LANES, readExecModelDefault } from './exec-model-default-lib.mjs';

const fmFable = '---\nexecModel: fable\n---\n\n# T\n';
const fmSonnet = '---\nexecModel: sonnet\n---\n\n# T\n';
const fmClaude = '---\nexecModel: claude\n---\n\n# T\n';
const fmSol = '---\nexecModel: sol\n---\n\n# T\n';
const fmNone = '# T\n\nbody\n';

test('EXEMPT_MECHANICAL_DEFAULT_LANE is whatever the toggle says (plan 3656)', () => {
  const { defaultLane } = readExecModelDefault();
  assert.equal(EXEMPT_MECHANICAL_DEFAULT_LANE, defaultLane);
  assert.ok(
    KNOWN_EXEC_LANES.includes(EXEMPT_MECHANICAL_DEFAULT_LANE),
    `default lane ${EXEMPT_MECHANICAL_DEFAULT_LANE} is not a known lane`,
  );
});

test('ensureExecModelForExemptMechanical: backfills the default lane only for an unstamped exempt-mechanical plan', () => {
  const lane = EXEMPT_MECHANICAL_DEFAULT_LANE;
  const exempt = '---\nspecReview: exempt-mechanical\n---\n\n# T\n';
  assert.match(ensureExecModelForExemptMechanical(exempt), new RegExp(`^execModel: ${lane}$`, 'm'));
  assert.equal(ensureExecModelForExemptMechanical(fmNone), fmNone);
  const reviewed = '---\nspecReview: abc123\n---\n\n# T\n';
  assert.equal(ensureExecModelForExemptMechanical(reviewed), reviewed);
});

test('ensureExecModelForExemptMechanical: matches exempt-mechanical case-insensitively', () => {
  const lane = EXEMPT_MECHANICAL_DEFAULT_LANE;
  for (const specReview of ['EXEMPT-MECHANICAL', 'Exempt-Mechanical']) {
    const body = `---\nspecReview: ${specReview}\n---\n\n# T\n`;
    assert.match(ensureExecModelForExemptMechanical(body), new RegExp(`^execModel: ${lane}$`, 'm'));
  }
});

test('ensureExecModelForExemptMechanical: preserves every explicit execModel value', () => {
  for (const lane of ['sonnet', 'fable', 'sol']) {
    const body = `---\nspecReview: exempt-mechanical\nexecModel: ${lane}\n---\n\n# T\n`;
    assert.equal(ensureExecModelForExemptMechanical(body), body);
  }
});

test('categoryCarriesFableSegment: true only for a category starting with FABLE-', () => {
  assert.equal(categoryCarriesFableSegment('FABLE-DQ'), true);
  assert.equal(categoryCarriesFableSegment('DQ'), false);
  assert.equal(categoryCarriesFableSegment('Other'), false);
  // "FABLE" alone (no trailing dash) isn't the segment shape.
  assert.equal(categoryCarriesFableSegment('FABLEISH'), false);
});

test('categoryCarriesSolSegment: true only for a category starting with SOL-', () => {
  assert.equal(categoryCarriesSolSegment('SOL-DQ'), true);
  assert.equal(categoryCarriesSolSegment('DQ'), false);
  assert.equal(categoryCarriesSolSegment('Other'), false);
  assert.equal(categoryCarriesSolSegment('SOLITARY'), false);
  // never cross-detected as the other lane's marker
  assert.equal(categoryCarriesSolSegment('FABLE-DQ'), false);
  assert.equal(categoryCarriesFableSegment('SOL-DQ'), false);
});

test('stripSolSegment: strips SOL- when present, else unchanged', () => {
  assert.equal(stripSolSegment('SOL-DQ'), 'DQ');
  assert.equal(stripSolSegment('DQ'), 'DQ');
  assert.equal(stripSolSegment('FABLE-DQ'), 'FABLE-DQ'); // not this lane's marker
});

test('stripExecModelSegment: strips whichever marker (if any) is present', () => {
  assert.equal(stripExecModelSegment('FABLE-DQ'), 'DQ');
  assert.equal(stripExecModelSegment('SOL-DQ'), 'DQ');
  assert.equal(stripExecModelSegment('DQ'), 'DQ');
  assert.equal(stripExecModelSegment('Other'), 'Other');
});

test('ensureExecModelForCategory: frontmatter-less body + FABLE- category → creates the block with the CANONICAL execModel: claude (plan 4551)', () => {
  const out = ensureExecModelForCategory(fmNone, 'FABLE-DQ');
  assert.match(out, /^---\r?\nexecModel: claude\r?\n---/);
  assert.match(out, /# T/); // original body preserved after the new block
});

test('ensureExecModelForCategory: existing frontmatter without execModel + FABLE- category → merges the key in', () => {
  const withSummary = "---\nsummary: 'x'\n---\n\n# T\n";
  const out = ensureExecModelForCategory(withSummary, 'FABLE-DQ');
  assert.match(out, /summary: 'x'/);
  assert.match(out, /execModel: claude/);
});

test('ensureExecModelForCategory: non-FABLE- category → content unchanged', () => {
  assert.equal(ensureExecModelForCategory(fmNone, 'DQ'), fmNone);
  assert.equal(ensureExecModelForCategory(fmNone, 'Other'), fmNone);
});

test('ensureExecModelForCategory: frontmatter-less body + SOL- category → creates the block with execModel: sol', () => {
  const out = ensureExecModelForCategory(fmNone, 'SOL-DQ');
  assert.match(out, /^---\r?\nexecModel: sol\r?\n---/);
  assert.match(out, /# T/); // original body preserved after the new block
});

test('ensureExecModelForCategory: existing frontmatter without execModel + SOL- category → merges the key in', () => {
  const withSummary = "---\nsummary: 'x'\n---\n\n# T\n";
  const out = ensureExecModelForCategory(withSummary, 'SOL-DQ');
  assert.match(out, /summary: 'x'/);
  assert.match(out, /execModel: sol/);
});

test('ensureExecModelForCategory: already execModel: sol → content unchanged (idempotent)', () => {
  assert.equal(ensureExecModelForCategory(fmSol, 'SOL-DQ'), fmSol);
});

test('ensureExecModelForCategory: already execModel: fable → content unchanged (idempotent)', () => {
  assert.equal(ensureExecModelForCategory(fmFable, 'FABLE-DQ'), fmFable);
});

test('ensureExecModelForCategory: an explicit conflicting execModel is never overwritten', () => {
  // keepExisting semantics — an author's own value always wins; the residual
  // filename/frontmatter conflict is a real authoring error, not this helper's job.
  assert.equal(ensureExecModelForCategory(fmSonnet, 'FABLE-DQ'), fmSonnet);
  assert.equal(ensureExecModelForCategory(fmFable, 'SOL-DQ'), fmFable);
});

test('assertStampableStatus: archive refuses routing and in-progress explains dispatch', () => {
  assert.throws(() => assertStampableStatus('archive', '1000-Other-foo.md'), {
    message:
      'stamp-exec-model: refusing to stamp 1000-Other-foo.md — it is archive/ (closed). Nothing to route on a completed plan.',
  });
  assert.throws(
    () => assertStampableStatus('in-progress', '1000-Other-foo.md'),
    /lane flip under a live worktree would desync the drain's dispatch.*BEFORE pickup.*pending-approval\//,
  );
});
