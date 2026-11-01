// New test file justification: per-file cloud chunk budget (plan 4567)
// Board reference rewriting.
import { test } from 'node:test';
import { assert, boardWith, syncBoardPlanRefs } from './move-plan-test-support.mjs';

test('syncBoardPlanRefs: rewrites the subfolder segment of a matching Plan/claim ref, sibling rows untouched', () => {
  const content = boardWith(
    // NOT run through sw(): this board-row cell is hand-typed test data that syncBoardPlanRefs
    // passes through byte-for-byte (it rewrites the path segment only) — the assertion below
    // checks the literal text survives unchanged, so both sides must stay the SAME literal.
    '| 050-Infra-foo | `abc` | 🔄 ACTIVE | `in-progress/050-Infra-foo.md` · session 1946 · host=`H` · 🟥 SEED-WRITE | 2026-07-19 17:55 | — |',
    '| 051-Infra-bar | `def` | 🔄 ACTIVE | `in-progress/051-Infra-bar.md` · session 1947 | 2026-07-19 17:56 | — |',
  );
  const r = syncBoardPlanRefs(content, {
    oldBasename: '050-Infra-foo.md',
    newBasename: '050-Infra-foo.md',
    target: 'ready',
  });
  assert.equal(r.changed, true);
  assert.equal(r.rows, 1);
  // The path is repointed; the rest of the cell (session/host/banner) is untouched.
  assert.match(r.content, /`ready\/050-Infra-foo\.md` · session 1946 · host=`H` · 🟥 SEED-WRITE/);
  assert.doesNotMatch(r.content, /in-progress\/050-Infra-foo\.md/);
  assert.match(r.content, /`in-progress\/051-Infra-bar\.md` · session 1947/);
});

test('syncBoardPlanRefs: no matching row → byte-identical no-op', () => {
  const content = boardWith(
    '| 051-Infra-bar | `def` | 🔄 ACTIVE | `in-progress/051-Infra-bar.md` | 2026-07-19 | — |',
  );
  const r = syncBoardPlanRefs(content, {
    oldBasename: '050-Infra-foo.md',
    newBasename: '050-Infra-foo.md',
    target: 'ready',
  });
  assert.equal(r.changed, false);
  assert.equal(r.content, content);
});

test('syncBoardPlanRefs: an already-correct path → byte-identical no-op (idempotent)', () => {
  const content = boardWith(
    '| 050-Infra-foo | `abc` | 🔄 ACTIVE | `ready/050-Infra-foo.md` · session 1946 | 2026-07-19 | — |',
  );
  const r = syncBoardPlanRefs(content, {
    oldBasename: '050-Infra-foo.md',
    newBasename: '050-Infra-foo.md',
    target: 'ready',
  });
  assert.equal(r.changed, false);
  assert.equal(r.content, content);
});

test('syncBoardPlanRefs: a same-move FABLE rename rewrites folder AND basename', () => {
  const content = boardWith(
    '| 050-Infra-foo | `abc` | 🔄 ACTIVE | `pending-approval/050-Infra-foo.md` · session 5 | 2026-07-19 | — |',
  );
  const r = syncBoardPlanRefs(content, {
    oldBasename: '050-Infra-foo.md',
    newBasename: '050-FABLE-Infra-foo.md',
    target: 'ready',
  });
  assert.equal(r.changed, true);
  assert.match(r.content, /`ready\/050-FABLE-Infra-foo\.md` · session 5/);
});

test('syncBoardPlanRefs: a bare (subfolder-less) ref changes only on a rename', () => {
  const bare = boardWith(
    '| 050-Infra-foo | `abc` | 🔄 ACTIVE | `050-Infra-foo.md` | 2026-07-19 | — |',
  );
  const same = syncBoardPlanRefs(bare, {
    oldBasename: '050-Infra-foo.md',
    newBasename: '050-Infra-foo.md',
    target: 'ready',
  });
  assert.equal(same.changed, false, 'no rename → the lint never flags a bare ref, so no diff');
  const renamed = syncBoardPlanRefs(bare, {
    oldBasename: '050-Infra-foo.md',
    newBasename: '050-FABLE-Infra-foo.md',
    target: 'ready',
  });
  assert.equal(renamed.changed, true, 'a rename would leave the bare ref BROKEN — must follow');
  assert.match(renamed.content, /`050-FABLE-Infra-foo\.md`/);
});

test('syncBoardPlanRefs: sentinel-less content → no-op, never a throw', () => {
  const r = syncBoardPlanRefs('# not a board\n', {
    oldBasename: '050-Infra-foo.md',
    newBasename: '050-Infra-foo.md',
    target: 'ready',
  });
  assert.equal(r.changed, false);
  assert.equal(r.content, '# not a board\n');
});
