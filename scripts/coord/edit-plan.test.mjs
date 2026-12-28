// scripts/edit-plan.test.mjs (plan 533, Task 1)
// Unit tests for edit-plan's pure logic: arg parsing, mode selection, and the literal
// find→replace transform. The git/coordWrite integration (resolve on $MAIN → freshen →
// commit → push) is exercised by the live tooling, not re-mocked here — same split as
// move-plan.test / coord-config.test.

// git-init-env-ok: the git clone runs in an embedded child script that deletes the GIT_* repo selectors itself
import test from 'node:test';
import assert from 'node:assert/strict';
import { syncBlockedByMirror } from './blocked-by-lib.mjs';
import { readFrontmatterKey } from './build-index-lib.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  bodyRegressions,
  PROTECTED_STAMP_KEYS,
  assertAllowRegressOk,
  parseEditArgs,
  selectMode,
  applyFindReplace,
  diffFrontmatterKeys,
  staleBaseRefusalMessage,
  wouldDropFrontmatter,
  frontmatterDropRefusalMessage,
  missingBaseShaRefusalMessage,
  invalidExecModelMessage,
} from './edit-plan.mjs';
import {
  DEFAULT_EDIT_BODY,
  sw,
  makeIsolatedRepo,
  installOneShotSiblingStampHook,
} from '../test-helpers/edit-plan-fixtures.mjs';
import { updatePlanStoreManifest } from './plan-store-ref.mjs'; // front-door-ok: plan 5518 prescribes flipping the phase2 manifest in fixtures.
import { seedPlanStore } from '../test-helpers/isolated-plan-repo.mjs';
import { claimRef } from './coord-refs.mjs';
import { LIFECYCLE_STAMP_OWNERS } from './plan-record.mjs';

// plan 338's inherited-git-env clear (GIT_DIR/GIT_WORK_TREE/…) runs at import of
// test-helpers/isolated-plan-repo.mjs above, so the temp-repo helpers below honour
// `git -C <tmpdir>` even when this suite runs inside a git hook.

test('parseEditArgs: id + value flags + booleans', () => {
  assert.deepEqual(parseEditArgs(['533', '--find', 'a', '--replace', 'b', '--all', '--dry']), {
    idOrName: '533',
    flags: { find: 'a', replace: 'b', all: true, dry: true },
  });
});

test('parseEditArgs: a value-flag consumes the next token even if it looks like a flag', () => {
  // The F1 fix: `--replace --dry` must yield replace='--dry', NOT strip --dry as a boolean.
  const { flags } = parseEditArgs(['533', '--find', 'x', '--replace', '--dry']);
  assert.equal(flags.replace, '--dry');
  assert.equal(flags.dry, undefined); // not set — it was consumed as the replace value
});

test('parseEditArgs: empty --replace value preserved', () => {
  assert.equal(parseEditArgs(['533', '--find', 'x', '--replace', '']).flags.replace, '');
});

test('parseEditArgs: unknown flag is a loud error (catches typos)', () => {
  assert.throws(() => parseEditArgs(['533', '--mesage', 'oops']), /unknown flag --mesage/);
});

test('parseEditArgs: a single-dash typo refuses loudly (plan 1769 deliberate strictness)', () => {
  // Pre-1769 the loop silently discarded `-dry` as an extra positional — a typo'd dry-run
  // flag ran a REAL edit. parseFlags refuses instead; this pins the new contract.
  assert.throws(() => parseEditArgs(['533', '--body', 'x.md', '-dry']), /unknown flag -dry/);
});

test('parseEditArgs: missing id → idOrName null', () => {
  assert.equal(parseEditArgs(['--body', 'x.md']).idOrName, null);
});

test('parseEditArgs: --base-sha is a value flag (plan 1642)', () => {
  const { flags } = parseEditArgs(['533', '--body', 'x.md', '--base-sha', 'deadbeef']);
  assert.equal(flags['base-sha'], 'deadbeef');
});

test('parseEditArgs: --allow-frontmatter-drop is a boolean flag (plan 3079)', () => {
  const { flags } = parseEditArgs(['533', '--body', 'x.md', '--allow-frontmatter-drop']);
  assert.equal(flags['allow-frontmatter-drop'], true);
});

test('selectMode: --body alone → body mode', () => {
  assert.deepEqual(selectMode({ body: 'x.md' }), { mode: 'body', file: 'x.md' });
});

test('selectMode: --find + --replace → replace mode, all defaults false', () => {
  assert.deepEqual(selectMode({ find: 'a', replace: 'b' }), {
    mode: 'replace',
    find: 'a',
    replace: 'b',
    all: false,
  });
});

test('selectMode: --all boolean threads through from flags', () => {
  assert.equal(selectMode({ find: 'a', replace: 'b', all: true }).all, true);
});

test('selectMode: --replace empty string is a valid (delete) replacement', () => {
  assert.deepEqual(selectMode({ find: 'a', replace: '' }), {
    mode: 'replace',
    find: 'a',
    replace: '',
    all: false,
  });
});

test('selectMode: --body + --find rejected', () => {
  assert.throws(() => selectMode({ body: 'x.md', find: 'a', replace: 'b' }), /cannot be combined/);
});

test('selectMode: half-specified find/replace rejected', () => {
  assert.throws(() => selectMode({ find: 'a' }), /must be given together/);
  assert.throws(() => selectMode({ replace: 'b' }), /must be given together/);
});

test('selectMode: no mode given rejected', () => {
  assert.throws(() => selectMode({}), /need --body/);
});

// plan 6858: the --set <key>=<value> mode.
test('parseEditArgs: --set repeats and takes space-separated pairs, --also stays legal with it', () => {
  const a = parseEditArgs(['6859', '--set', 'epic=x', '--set', 'epicStep=2']).flags;
  assert.deepEqual(a.set, ['epic=x', 'epicStep=2']);
  const b = parseEditArgs(['6859', '--set', 'epic=x', 'epicStep=2', '--also', '1', '2']).flags;
  assert.deepEqual(b.set, ['epic=x', 'epicStep=2']);
  assert.deepEqual(b.also, ['1', '2']);
});

test('parseEditArgs: --set with --body, --find, --replace or --base-sha is a usage error', () => {
  for (const extra of [
    ['--body', 'x.md'],
    ['--find', 'a'],
    ['--replace', 'b'],
    ['--base-sha', 'deadbeef'],
  ])
    assert.throws(
      () => parseEditArgs(['6859', '--set', 'epic=none', ...extra]),
      /mutually exclusive/,
      extra[0],
    );
});

test('selectMode: --set pairs → set mode, values kept in order', () => {
  assert.deepEqual(selectMode({ set: ['epic=uk-pages', 'epicStep=2', 'priority=high'] }), {
    mode: 'set',
    pairs: [
      { key: 'epic', value: 'uk-pages' },
      { key: 'epicStep', value: '2' },
      { key: 'priority', value: 'high' },
    ],
    unsets: [],
  });
  // the first = splits; the rest belongs to the value
  assert.deepEqual(selectMode({ set: ['summary=a=b'] }).pairs, [{ key: 'summary', value: 'a=b' }]);
});

test('selectMode: --set combined with --body, --find/--replace or --all is a usage error', () => {
  assert.throws(() => selectMode({ set: ['epic=none'], body: 'x.md' }), /cannot be combined/);
  assert.throws(
    () => selectMode({ set: ['epic=none'], find: 'a', replace: 'b' }),
    /cannot be combined/,
  );
  assert.throws(() => selectMode({ set: ['epic=none'], all: true }), /--all/);
});

test('selectMode: a malformed --set pair is refused before any publish', () => {
  for (const bad of [
    'epic',
    '=x',
    '1key=x',
    'bad-key=x',
    'epic=',
    'epic= x',
    'epic=x ',
    'epic=a\nb',
  ])
    assert.throws(() => selectMode({ set: [bad] }), /--set/, JSON.stringify(bad));
  assert.throws(() => selectMode({ set: ['epic=a', 'epic=b'] }), /given twice/);
  assert.throws(() => selectMode({ set: [] }), /at least one/);
});

test('selectMode: plan 6858 epic=none together with epicStep is a usage error', () => {
  assert.throws(() => selectMode({ set: ['epic=none', 'epicStep=2'] }), /cannot be given together/);
  assert.throws(() => selectMode({ set: ['epicStep=2', 'epic=none'] }), /cannot be given together/);
  assert.equal(selectMode({ set: ['epic=x', 'epicStep=2'] }).pairs.length, 2);
});

test('selectMode: the generated Blocked-by mirror keys are refused and point at move-plan', () => {
  for (const key of ['blockedBy', 'blockedReason', 'blockedSince'])
    assert.throws(() => selectMode({ set: [`${key}=x`] }), /generated mirror[\s\S]*move-plan/);
});

test('selectMode: epic and epicStep values are checked with the record helpers', () => {
  for (const value of ['Bad_Value', 'Bad Value', 'a--b'])
    assert.throws(() => selectMode({ set: [`epic=${value}`] }), /--set epic/);
  for (const value of ['0', '-1', '1.5', 'two'])
    assert.throws(() => selectMode({ set: [`epicStep=${value}`] }), /--set epicStep/);
  assert.equal(selectMode({ set: ['epic=none'] }).pairs[0].value, 'none');
  assert.equal(selectMode({ set: ['epicStep=12'] }).pairs[0].value, '12');
});

test('applyFindReplace: default replaces a unique match', () => {
  assert.equal(applyFindReplace('a X a', 'X', 'Y', false), 'a Y a');
});

for (const [content, find] of [
  ['a X a X a', 'X'],
  ['aaa', 'aa'],
]) {
  test(`applyFindReplace: default refuses two starts for ${JSON.stringify(find)}`, () => {
    assert.throws(() => applyFindReplace(content, find, 'Y', false), /2 matches.*context.*--all/);
  });
}

test('applyFindReplace: default reports three overlapping matches', () => {
  assert.throws(() => applyFindReplace('aaaa', 'aa', 'Y', false), {
    editExit: 2,
    message: /3 matches.*context.*--all/,
  });
});

test('applyFindReplace: empty replacement deletes the unique match', () => {
  assert.equal(applyFindReplace('a X a', 'X ', '', false), 'a a');
});

test('applyFindReplace: --all replaces every occurrence', () => {
  assert.equal(applyFindReplace('a X a X a', 'X', 'Y', true), 'a Y a Y a');
  assert.equal(applyFindReplace('aaa', 'aa', 'Y', true), 'Ya');
});

test('applyFindReplace: replacement is literal — $& / $1 not interpreted', () => {
  // String#replace with a string pattern would expand `$&`; the function replacer must not.
  assert.equal(applyFindReplace('hello', 'hello', '$& $1 $$', false), '$& $1 $$');
  assert.equal(applyFindReplace('a a', 'a', '$&!', true), '$&! $&!');
});

test('applyFindReplace: find absent → content unchanged', () => {
  assert.equal(applyFindReplace('abc', 'Z', 'Y', false), 'abc');
});

test('applyFindReplace: checkbox check-off (the canonical use)', () => {
  const before = '- [ ] **T1** — build the thing\n- [ ] **T2** — doc it';
  const after = applyFindReplace(before, '- [ ] **T1**', '- [x] **T1**', false);
  assert.equal(after, '- [x] **T1** — build the thing\n- [ ] **T2** — doc it');
});

test('applyFindReplace: empty --find rejected', () => {
  assert.throws(() => applyFindReplace('abc', '', 'Y', false), /non-empty/);
});

for (const all of [false, true]) {
  for (const [label, find, replace, expectedSince, expectedReason] of [
    ['unrelated body edit', 'Old body', 'New body', '2026-11-03', 'plan 1823'],
    ['changed blocker', 'plan 1823', 'plan 1824', '2026-11-05', 'plan 1824'],
    [
      'same blocker new prose',
      'plan 1823',
      'plan 1823 lands first',
      '2026-11-03',
      'plan 1823 lands first',
    ],
  ]) {
    test(`5712 F1: ${label} preserves mirror history (all=${all})`, () => {
      const before =
        '---\nblockedBy: ["[[1823-x]]"]\nblockedReason: "plan 1823"\nblockedSince: 2026-11-03\n---\n\n**Blocked-by:** plan 1823\n\nOld body\n';
      const edited = applyFindReplace(before, find, replace, all);
      for (const key of ['blockedBy', 'blockedReason', 'blockedSince']) {
        assert.equal(readFrontmatterKey(edited, key), readFrontmatterKey(before, key));
      }
      const synced = syncBlockedByMirror(edited, {
        folder: 'waiting-blocked',
        planRels: [
          'docs/superpowers/plans/ready/1823-x.md',
          'docs/superpowers/plans/ready/1824-x.md',
        ],
        today: '2026-11-05',
      }).content;
      assert.equal(readFrontmatterKey(synced, 'blockedSince'), expectedSince);
      assert.equal(readFrontmatterKey(synced, 'blockedReason'), expectedReason);
      assert.ok(synced.includes(replace));
    });
  }
}

// ---------------------------------------------------------------------------------------
// plan 1642 — the pure stale-base-guard helpers: diffFrontmatterKeys (diagnostic diff) and
// staleBaseRefusalMessage (the refusal text the publish attempt throws). The live retry/
// coordWrite integration is exercised by the CLI tests further down.

test('diffFrontmatterKeys: detects added/changed frontmatter keys, ignores unchanged ones', () => {
  const base = '---\nsummary: s\n---\n\nbody';
  const master = '---\nsummary: s\nstage: specced\nspecReview: abc123\n---\n\nbody';
  const diffs = diffFrontmatterKeys(base, master);
  const byKey = Object.fromEntries(diffs.map((d) => [d.key, d]));
  assert.equal(byKey.stage.baseValue, null);
  assert.equal(byKey.stage.masterValue, 'specced');
  assert.equal(byKey.specReview.masterValue, 'abc123');
  assert.equal(byKey.summary, undefined, 'unchanged key is not reported as a diff');
});

test('diffFrontmatterKeys: a key REMOVED on master is reported (masterValue null)', () => {
  const base = '---\nsummary: s\nstage: specced\n---\n\nbody';
  const master = '---\nsummary: s\n---\n\nbody';
  const diffs = diffFrontmatterKeys(base, master);
  assert.deepEqual(diffs, [{ key: 'stage', baseValue: 'specced', masterValue: null }]);
});

test('diffFrontmatterKeys: no frontmatter on either side → empty diff', () => {
  assert.deepEqual(diffFrontmatterKeys('# Title\n\nbody', '# Title\n\nother body'), []);
});

test('staleBaseRefusalMessage: calls out stage/specReview on their own CLOBBER RISK line', () => {
  const base = '---\nsummary: s\n---\n\nbody';
  const master = '---\nsummary: s\nstage: specced\nspecReview: abc123\n---\n\nbody';
  const msg = staleBaseRefusalMessage('1635-Infra-x.md', base, master);
  assert.match(msg, /CLOBBER RISK/);
  assert.match(msg, /stage: \(absent\) → specced/);
  assert.match(msg, /specReview: \(absent\) → abc123/);
  assert.match(msg, /stale-base/);
  assert.match(msg, /--find\/--replace/);
});

test('staleBaseRefusalMessage: a non-frontmatter (body-prose-only) change still gets a clear fallback line', () => {
  const base = '---\nsummary: s\n---\n\nold body';
  const master = '---\nsummary: s\n---\n\nnew body';
  const msg = staleBaseRefusalMessage('x.md', base, master);
  assert.match(msg, /no frontmatter-key changes detected/);
  assert.doesNotMatch(msg, /CLOBBER RISK/);
});

test('staleBaseRefusalMessage: a non-loud frontmatter change is still shown, just not as CLOBBER RISK', () => {
  const base = '---\nsummary: old\n---\n\nbody';
  const master = '---\nsummary: new\n---\n\nbody';
  const msg = staleBaseRefusalMessage('x.md', base, master);
  assert.match(msg, /other frontmatter changes/);
  assert.match(msg, /summary: old → new/);
  assert.doesNotMatch(msg, /CLOBBER RISK/);
});

// ---------------------------------------------------------------------------------------
// plan 3079 — the frontmatter-drop guard's pure helpers: wouldDropFrontmatter (the trigger
// predicate) and frontmatterDropRefusalMessage (the refusal text mutate() throws). Mirrors the
// plan-1642 stale-base tests above in style/placement; the live mutate()/coordWrite wiring
// (`!flags['allow-frontmatter-drop'] && wouldDropFrontmatter(bodyBytes, freshContent)` in
// edit-plan.mjs) is exercised here by asserting that exact gate expression directly, same as
// the CLI's own guard — these stay pure unit tests rather than needing a full isolated-repo run.

test('wouldDropFrontmatter: frontmatter-less body vs a stamped master → true (case 1)', () => {
  const body = '# Title\n\nsome new body text with no frontmatter fence\n';
  const master = '---\nstage: specced\nexecModel: sonnet\n---\n\n# Title\n\nold body\n';
  assert.equal(wouldDropFrontmatter(body, master), true);
});

test('frontmatterDropRefusalMessage: names every doomed frontmatter key (case 1)', () => {
  const master = '---\nstage: specced\nexecModel: sonnet\nspecReview: abc123\n---\n\nbody\n';
  const msg = frontmatterDropRefusalMessage('3079-x.md', master);
  assert.match(msg, /stage/);
  assert.match(msg, /execModel/);
  assert.match(msg, /specReview/);
  assert.match(msg, /--allow-frontmatter-drop/);
  assert.match(msg, /3079-x\.md/);
});

test('wouldDropFrontmatter + --allow-frontmatter-drop: the CLI gate does not refuse (case 2)', () => {
  // Mirrors mutate()'s own guard expression verbatim: `!flags['allow-frontmatter-drop'] &&
  // wouldDropFrontmatter(bodyBytes, freshContent)` — with the flag set, the guard never fires
  // even though the drop condition itself is still true.
  const body = 'no frontmatter here\n';
  const master = '---\nstage: specced\n---\n\nbody\n';
  const { flags } = parseEditArgs(['3079', '--body', 'x.md', '--allow-frontmatter-drop']);
  assert.equal(wouldDropFrontmatter(body, master), true, 'the drop condition is still true');
  assert.equal(
    !flags['allow-frontmatter-drop'] && wouldDropFrontmatter(body, master),
    false,
    'but the flag suppresses the CLI guard',
  );
});

test('wouldDropFrontmatter: body WITH its own frontmatter block → false (case 3, wholesale replace unchanged)', () => {
  const body = '---\nstage: draft\n---\n\nnew body\n';
  const master = '---\nstage: specced\nexecModel: sonnet\n---\n\nold body\n';
  assert.equal(wouldDropFrontmatter(body, master), false);
});

test('wouldDropFrontmatter: master has NO frontmatter fence either → false (case 4, nothing to drop)', () => {
  const body = '# Title\n\nnew body, no fence\n';
  const master = '# Title\n\nold body, also no fence\n';
  assert.equal(wouldDropFrontmatter(body, master), false);
});

// ---------------------------------------------------------------------------------------
// plan 3244 — missingBaseShaRefusalMessage: the pure message builder for the mandatory
// --base-sha refusal that replaced plan 1642 review fix [A]'s auto-capture. Mirrors the
// staleBaseRefusalMessage/frontmatterDropRefusalMessage unit tests above in style/placement;
// the live CLI wiring (the `if (!baseSha)` gate in main()) is exercised by the CLI tests
// further down.

test('missingBaseShaRefusalMessage: names --base-sha, the rev-parse capture step, and the "authored from" wording', () => {
  const msg = missingBaseShaRefusalMessage('3244');
  assert.match(msg, /--base-sha/);
  assert.match(msg, /rev-parse/);
  assert.match(msg, /authored from/);
  assert.match(msg, /3244/, 'echoes the id/basename the caller typed');
});

// plan 3341: invalidExecModelMessage — the pure refusal-message helper for an execModel
// write the shared VALID_EXEC_MODELS enum doesn't recognize. Mirrors the placement/style
// of the other refusal-message unit tests above; the live CLI wiring (the check in
// main() right after `afterBody` is computed) is exercised by the CLI tests further down.
test('invalidExecModelMessage: names the bad value, the basename, and the valid set', () => {
  const msg = invalidExecModelMessage('060-Infra-foo.md', 'opus');
  assert.match(msg, /"opus"/);
  assert.match(msg, /060-Infra-foo\.md/);
  assert.match(msg, /claude|sol/);
  assert.match(msg, /absent reads as claude/);
});

for (const blocker of ['1823', '1824']) {
  test(`5712 F085284: --body without mirror keys ${blocker === '1823' ? 'preserves blockedSince for the same blocker' : 're-stamps blockedSince for a changed blocker'}`, () => {
    const authored = `${DEFAULT_EDIT_BODY.replace('📋 READY', '⏳ WAITING-BLOCKED')}\n**Blocked-by:** plan 1823\n`;
    const before = authored.replace(
      '---\n',
      '---\nblockedBy: ["[[1823-x]]"]\nblockedReason: "plan 1823"\nblockedSince: 2026-11-03\n',
    );
    const repo = makeIsolatedRepo({ startFolder: 'waiting-blocked', body: before });
    try {
      for (const id of ['1823', '1824']) {
        writeFileSync(join(repo.dir, `docs/superpowers/plans/ready/${id}-x.md`), DEFAULT_EDIT_BODY);
      }
      repo.g('add', 'docs/superpowers/plans/ready');
      repo.g('commit', '-qm', 'seed blocker plans');
      repo.g('push', '-q', 'origin', 'master');
      const baseSha = repo.g('rev-parse', `HEAD:${repo.srcRel}`).trim();
      const bodyFile = join(repo.dir, '.scratch-body.md');
      writeFileSync(
        bodyFile,
        authored.replace('plan 1823', `plan ${blocker}`).replace('Body.', 'Body v2.'),
      );
      const args = [repo.editPlan, '060', '--body', bodyFile, '--base-sha', baseSha];
      execFileSync('node', args, { cwd: repo.dir, encoding: 'utf8' });
      repo.g('fetch', '-q', 'origin', 'master');
      const written = repo.g('show', `origin/master:${repo.srcRel}`);
      const since = readFrontmatterKey(written, 'blockedSince');
      if (blocker === '1823') assert.equal(since, '2026-11-03');
      else {
        assert.notEqual(since, '2026-11-03');
        assert.match(since, /^\d{4}-\d{2}-\d{2}$/);
      }
      assert.equal(readFrontmatterKey(written, 'blockedBy'), `["[[${blocker}-x]]"]`);
      assert.equal(readFrontmatterKey(written, 'blockedReason'), `plan ${blocker}`);
      assert.match(written, /Body v2\./);
      const tip = repo.g('rev-parse', 'origin/master').trim();
      // Retry with the original base: the authored body plus its carried mirror is already stored.
      execFileSync('node', args, { cwd: repo.dir, encoding: 'utf8' });
      repo.g('fetch', '-q', 'origin', 'master');
      assert.equal(repo.g('rev-parse', 'origin/master').trim(), tip);
    } finally {
      repo.cleanup();
    }
  });
}

// plan 5730: execModel is a lifecycle stamp owned by stamp-exec-model, so edit-plan writes it
// only under --allow-regress; these tests pin the basename/INDEX/retry behaviour of such a write.
const LANE_OVERRIDE = ['--allow-regress', 'test: lane stamp written through edit-plan'];

test('edit-plan CLI: an edit that ADDS execModel: sol keeps its basename and INDEX path (plan 1362 D2)', () => {
  const repo = makeIsolatedRepo();
  try {
    const beforeIndex = repo.g('show', 'origin/master:docs/INDEX.md');
    const baseSha = repo.g('rev-parse', `HEAD:${repo.srcRel}`).trim();
    const newBody = DEFAULT_EDIT_BODY.replace(
      '---\nsummary: Test plan for edit-plan FABLE- auto-stamp\n---',
      '---\nsummary: Test plan for edit-plan FABLE- auto-stamp\nexecModel: sol\n---',
    );
    const bodyFile = join(repo.dir, '.scratch-body.md');
    writeFileSync(bodyFile, newBody);
    const out = execFileSync(
      'node',
      [repo.editPlan, '060', '--body', bodyFile, '--base-sha', baseSha, ...LANE_OVERRIDE],
      { cwd: repo.dir, encoding: 'utf8' },
    );
    assert.doesNotMatch(out, /renamed to/);

    repo.g('fetch', '-q', 'origin', 'master');
    const tree = repo.g('ls-tree', '-r', '--name-only', 'origin/master');
    assert.match(tree, /ready\/060-Infra-foo\.md/, 'plan keeps its basename on origin');
    assert.doesNotMatch(tree, /ready\/060-SOL-Infra-foo\.md$/m, 'no marked duplicate is created');
    const newPlanBody = repo.g(
      'show',
      'origin/master:docs/superpowers/plans/ready/060-Infra-foo.md',
    );
    assert.match(newPlanBody, /^execModel: sol$/m);
    assert.equal(
      repo.g('show', 'origin/master:docs/INDEX.md'),
      beforeIndex,
      'lane edit keeps INDEX unchanged',
    );
  } finally {
    repo.cleanup();
  }
});

// plan 3341: the sol-lane twin of the SOL- auto-stamp test above, via --find/--replace
// (no --base-sha plumbing needed) rather than --body — proves lane stamp's
// generalization to `sol` is actually WIRED into edit-plan's live coordWrite path, not
// just correct in isolation.
test('edit-plan CLI: a --find/--replace edit that ADDS execModel: sol keeps its basename and INDEX path (plan 3341)', () => {
  const repo = makeIsolatedRepo();
  try {
    const beforeIndex = repo.g('show', 'origin/master:docs/INDEX.md');
    const out = execFileSync(
      'node',
      [
        repo.editPlan,
        '060',
        '--find',
        '---\nsummary: Test plan for edit-plan FABLE- auto-stamp\n---',
        '--replace',
        '---\nsummary: Test plan for edit-plan FABLE- auto-stamp\nexecModel: sol\n---',
        ...LANE_OVERRIDE,
      ],
      { cwd: repo.dir, encoding: 'utf8' },
    );
    assert.doesNotMatch(out, /renamed to/);

    repo.g('fetch', '-q', 'origin', 'master');
    const tree = repo.g('ls-tree', '-r', '--name-only', 'origin/master');
    assert.match(tree, /ready\/060-Infra-foo\.md/, 'plan keeps its basename on origin');
    assert.doesNotMatch(tree, /ready\/060-SOL-Infra-foo\.md$/m, 'no marked duplicate is created');
    const newPlanBody = repo.g(
      'show',
      'origin/master:docs/superpowers/plans/ready/060-Infra-foo.md',
    );
    assert.match(newPlanBody, /^execModel: sol$/m);
    assert.equal(
      repo.g('show', 'origin/master:docs/INDEX.md'),
      beforeIndex,
      'lane edit keeps INDEX unchanged',
    );
  } finally {
    repo.cleanup();
  }
});

// Force EXACTLY ONE non-ff push during the subprocess edit-plan run — same trick as
// move-plan.test.mjs's installOneShotNonFfHook (adapted): a sibling pushes a neutral
// file right before OUR push lands, forcing coordWrite's retry loop to fire once. This
// is the scenario the self-heal comment in edit-plan.mjs's mutate() exists for: a
// FAILED first attempt leaves `rel` missing from disk (coordWrite's generic revert
// can't undo a rename) — the retry's mutate() must recover and still land correctly.
function installOneShotNonFfHook(dir, origin) {
  const posix = (p) => p.replace(/\\/g, '/');
  const hooksDir = join(dir, '.git', 'hooks');
  mkdirSync(hooksDir, { recursive: true });
  const sentinel = join(dir, '.git', 'nonff-fired');
  const fixture = join(dir, '.git', 'sibling-push.mjs');
  writeFileSync(
    fixture,
    [
      "import { execFileSync } from 'node:child_process';",
      "import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';",
      "import { tmpdir } from 'node:os';",
      "import { join } from 'node:path';",
      "for (const k of ['GIT_DIR','GIT_WORK_TREE','GIT_INDEX_FILE','GIT_OBJECT_DIRECTORY','GIT_COMMON_DIR','GIT_NAMESPACE','GIT_PREFIX']) delete process.env[k];",
      'const origin = process.argv[2];',
      "const sib = mkdtempSync(join(tmpdir(), 'editplan-sib-'));",
      "execFileSync('git', ['clone', '-q', origin, sib]);",
      "execFileSync('git', ['-C', sib, 'config', 'user.email', 'sib@t.t']);",
      "execFileSync('git', ['-C', sib, 'config', 'user.name', 'sib']);",
      "writeFileSync(join(sib, 'sibling-neutral.txt'), 'theirs\\n');",
      "execFileSync('git', ['-C', sib, 'add', 'sibling-neutral.txt']);",
      "execFileSync('git', ['-C', sib, 'commit', '-qm', 'sibling advance']);",
      "execFileSync('git', ['-C', sib, 'push', '-q', 'origin', 'master']);",
      'rmSync(sib, { recursive: true, force: true });',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(hooksDir, 'pre-push'),
    [
      '#!/bin/sh',
      `if [ ! -f '${posix(sentinel)}' ]; then`,
      `  : > '${posix(sentinel)}'`,
      `  '${posix(process.execPath)}' '${posix(fixture)}' '${posix(origin)}' || exit 1`,
      'fi',
      'exit 0',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
}

test('edit-plan CLI: a sol frontmatter edit survives a forced non-ff retry (plan 1362 self-heal)', () => {
  const repo = makeIsolatedRepo();
  try {
    // The forced retry's sibling push touches an unrelated neutral file (never our plan's
    // content — see installOneShotNonFfHook above), so the base sha captured before the
    // subprocess starts stays valid for every coordWrite attempt in this run.
    const baseSha = repo.g('rev-parse', `HEAD:${repo.srcRel}`).trim();
    installOneShotNonFfHook(repo.dir, repo.origin);
    const newBody = DEFAULT_EDIT_BODY.replace(
      '---\nsummary: Test plan for edit-plan FABLE- auto-stamp\n---',
      '---\nsummary: Test plan for edit-plan FABLE- auto-stamp\nexecModel: sol\n---',
    );
    const bodyFile = join(repo.dir, '.scratch-body.md');
    writeFileSync(bodyFile, newBody);
    const out = execFileSync(
      'node',
      [repo.editPlan, '060', '--body', bodyFile, '--base-sha', baseSha, ...LANE_OVERRIDE],
      { cwd: repo.dir, encoding: 'utf8' },
    );
    assert.doesNotMatch(out, /renamed to/);

    repo.g('fetch', '-q', 'origin', 'master');
    const tree = repo.g('ls-tree', '-r', '--name-only', 'origin/master');
    assert.match(tree, /ready\/060-Infra-foo\.md/, 'plan renamed on origin after the retry');
    assert.doesNotMatch(tree, /ready\/060-SOL-Infra-foo\.md$/m, 'old basename is gone');
    assert.match(
      tree,
      /sibling-neutral\.txt/,
      'the sibling advance that forced the retry landed too',
    );
    const newPlanBody = repo.g(
      'show',
      'origin/master:docs/superpowers/plans/ready/060-Infra-foo.md',
    );
    assert.match(newPlanBody, /^execModel: sol$/m);
  } finally {
    repo.cleanup();
  }
});

test('edit-plan CLI: --body REFUSES when a sibling stamps the plan between base-read and push (plan 1642 stale-base guard, the plan-1635 incident)', () => {
  const repo = makeIsolatedRepo();
  try {
    // The base sha is captured BEFORE the sibling's stamp lands — the sibling only fires
    // once OUR OWN push reaches the pre-push hook (installOneShotSiblingStampHook), so this
    // sha is exactly what a compliant caller would have read+authored from.
    const baseSha = repo.g('rev-parse', `HEAD:${repo.srcRel}`).trim();
    installOneShotSiblingStampHook(repo.dir, repo.origin, repo.srcRel, 'stage: specced');
    const newBody = DEFAULT_EDIT_BODY.replace('Body.', 'Body v2 (unaware of the stamp).');
    const bodyFile = join(repo.dir, '.scratch-body.md');
    writeFileSync(bodyFile, newBody);

    assert.throws(
      () =>
        execFileSync('node', [repo.editPlan, '060', '--body', bodyFile, '--base-sha', baseSha], {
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

    // The sibling's landed stamp must survive untouched — never clobbered — and our stale
    // content must never have landed.
    repo.g('fetch', '-q', 'origin', 'master');
    const landed = repo.g('show', `origin/master:${repo.srcRel}`);
    assert.match(landed, /^stage: specced$/m, "sibling's stamp preserved on master");
    assert.doesNotMatch(landed, /Body v2/, 'our stale --body content never landed');
  } finally {
    repo.cleanup();
  }
});

// plan 3079 — the frontmatter-drop guard through the REAL mutate()/coordWrite path. The pure
// helper tests above pin the predicate and the message; these two pin the WIRING, which a
// retyped copy of the guard expression cannot: remove or miswire the check in mutate() and
// these go red. Same isolated-repo harness as the plan-1642 stale-base CLI tests above.

test('edit-plan CLI: --body REFUSES a frontmatter-less body over a stamped plan (plan 3079 frontmatter-drop guard)', () => {
  const repo = makeIsolatedRepo();
  try {
    const baseSha = repo.g('rev-parse', `HEAD:${repo.srcRel}`).trim();
    // A body authored WITHOUT a frontmatter fence — the exact 2026-08-09 authoring bug.
    const newBody = ['# 060-Infra-foo', '', 'Rewritten body, no frontmatter fence.', ''].join('\n');
    const bodyFile = join(repo.dir, '.scratch-body.md');
    writeFileSync(bodyFile, newBody);

    assert.throws(
      () =>
        execFileSync('node', [repo.editPlan, '060', '--body', bodyFile, '--base-sha', baseSha], {
          cwd: repo.dir,
          encoding: 'utf8',
        }),
      (e) => {
        const out = `${e.stdout || ''}${e.stderr || ''}`;
        assert.match(out, /frontmatter-drop guard/);
        assert.match(out, /summary/, 'names the key that would be lost');
        assert.match(out, /--allow-frontmatter-drop/, 'names the escape hatch');
        return true;
      },
    );

    // Master's stamped copy must survive BYTE-IDENTICAL — a partial "frontmatter still
    // present" check would pass a mutation that kept `summary:` while rewriting the rest.
    repo.g('fetch', '-q', 'origin', 'master');
    const landed = repo.g('show', `origin/master:${repo.srcRel}`);
    assert.equal(landed, DEFAULT_EDIT_BODY, 'the plan on master is completely untouched');
  } finally {
    repo.cleanup();
  }
});

test('edit-plan CLI: --allow-frontmatter-drop lets the same frontmatter-less body through (plan 3079 escape hatch)', () => {
  const repo = makeIsolatedRepo();
  try {
    const baseSha = repo.g('rev-parse', `HEAD:${repo.srcRel}`).trim();
    const newBody = ['# 060-Infra-foo', '', 'Deliberately de-stamped body.', ''].join('\n');
    const bodyFile = join(repo.dir, '.scratch-body.md');
    writeFileSync(bodyFile, newBody);

    execFileSync(
      'node',
      [repo.editPlan, '060', '--body', bodyFile, '--base-sha', baseSha, '--allow-frontmatter-drop'],
      { cwd: repo.dir, encoding: 'utf8' },
    );

    // BYTE-IDENTICAL to what we asked for — so "the whole frontmatter block is gone" is
    // proven by the comparison itself, not by probing for one key that happened to vanish.
    repo.g('fetch', '-q', 'origin', 'master');
    const landed = repo.g('show', `origin/master:${repo.srcRel}`);
    assert.equal(landed, newBody, 'the opted-in replace landed exactly as authored');
  } finally {
    repo.cleanup();
  }
});

test('edit-plan CLI: --find/--replace is UNCHANGED by the plan-1642 guard — still applies against the fresh retry base under the same forced sibling stamp', () => {
  const repo = makeIsolatedRepo();
  try {
    installOneShotSiblingStampHook(repo.dir, repo.origin, repo.srcRel, 'stage: specced');
    const out = execFileSync(
      'node',
      [repo.editPlan, '060', '--find', 'Body.', '--replace', 'Body (edited).'],
      { cwd: repo.dir, encoding: 'utf8' },
    );
    assert.match(out, /committed \+ pushed/);
    repo.g('fetch', '-q', 'origin', 'master');
    const landed = repo.g('show', `origin/master:${repo.srcRel}`);
    assert.match(landed, /^stage: specced$/m, "sibling's stamp preserved");
    assert.match(landed, /Body \(edited\)\./, 'our find/replace applied cleanly on the retry');
  } finally {
    repo.cleanup();
  }
});

test('edit-plan CLI: an unresolvable --base-sha fails fast with exit 2 (no coordWrite/lock entered)', () => {
  const repo = makeIsolatedRepo();
  try {
    const bodyFile = join(repo.dir, '.scratch-body.md');
    writeFileSync(bodyFile, DEFAULT_EDIT_BODY.replace('Body.', 'Body v2.'));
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
            'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
          ],
          { cwd: repo.dir, encoding: 'utf8' },
        ),
      (e) => {
        assert.equal(e.status, 2);
        assert.match(`${e.stdout || ''}${e.stderr || ''}`, /--base-sha/);
        return true;
      },
    );
    // Nothing pushed — origin still holds only the original seed commit's content.
    repo.g('fetch', '-q', 'origin', 'master');
    const landed = repo.g('show', `origin/master:${repo.srcRel}`);
    assert.match(landed, /Body\./, 'origin untouched by the failed invocation');
  } finally {
    repo.cleanup();
  }
});

test(
  'edit-plan CLI: --dry --body skips the stale-base capture entirely — an otherwise-' +
    'unresolvable --base-sha does not block a dry preview (plan 1642 review fix [E])',
  () => {
    const repo = makeIsolatedRepo();
    try {
      const bodyFile = join(repo.dir, '.scratch-body.md');
      writeFileSync(bodyFile, DEFAULT_EDIT_BODY.replace('Body.', 'Body v2.'));
      // Pre-fix, the --base-sha resolution ran UNCONDITIONALLY before the dry check, so this
      // unresolvable sha would exit 2 even under --dry. Post-fix, --dry skips the capture
      // entirely and the preview succeeds.
      const out = execFileSync(
        'node',
        [
          repo.editPlan,
          '060',
          '--body',
          bodyFile,
          '--base-sha',
          'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
          '--dry',
        ],
        { cwd: repo.dir, encoding: 'utf8' },
      );
      assert.match(out, /^\[dry\]/);
      repo.g('fetch', '-q', 'origin', 'master');
      assert.match(repo.g('show', `origin/master:${repo.srcRel}`), /Body\./, 'nothing pushed');
    } finally {
      repo.cleanup();
    }
  },
);

// ---------------------------------------------------------------------------------------
// plan 3244 — retiring the auto-capture stale-base blind spot: --base-sha is now REQUIRED
// for --body, and the two measured incidents (2026-08-12 plan-2339 sequential-stale-author,
// 2026-08-08 plan-2977 lane-move-vs-edit) get direct regression coverage here. (c) and (d)
// round out the four cases the plan calls for: missing-flag refusal, and the happy path
// (already covered above by "an explicit --base-sha pinned to the CURRENT blob behaves like
// auto-capture" — that test IS case (d): sha captured at read time, no intervening write,
// proceeds cleanly).

test(
  'edit-plan CLI: (a) a sequential second --body edit that omits --base-sha (relying on the ' +
    'now-retired auto-capture) refuses instead of silently dropping the first edit — the ' +
    '2026-08-12 plan-2339 sequential-stale-author incident, shape 1. RED against pre-change ' +
    'edit-plan.mjs: auto-capture resolved the second base to the FRESH (post-edit1) tip, which ' +
    'trivially matched at compare time, so the guard passed and edit1 was silently dropped.',
  () => {
    const repo = makeIsolatedRepo();
    try {
      const baseSha = repo.g('rev-parse', `HEAD:${repo.srcRel}`).trim();

      // Edit1: authored correctly against the real base, lands cleanly.
      const body1 = DEFAULT_EDIT_BODY.replace('Body.', 'Body v1 (first edit, adds a section).');
      const bodyFile1 = join(repo.dir, '.scratch-body1.md');
      writeFileSync(bodyFile1, body1);
      const out1 = execFileSync(
        'node',
        [repo.editPlan, '060', '--body', bodyFile1, '--base-sha', baseSha],
        { cwd: repo.dir, encoding: 'utf8' },
      );
      assert.match(out1, /committed \+ pushed/);

      // Edit2: a SEPARATE invocation authored from the SAME stale in-context copy a session
      // composing several --body edits in a row carries — and, matching the actual incident,
      // omits --base-sha (the pre-fix optional auto-capture path). Post-fix this is refused
      // outright by the mandatory-flag guard BEFORE it can even reach the stale-base compare,
      // closing the hole at its root instead of relying on the compare to catch a base that was
      // never even captured. Pre-fix, auto-capture resolved the base to the CURRENT (post-edit1)
      // origin/master tip — which trivially matched at compare time since nothing else had
      // changed — so the guard passed and edit1's addition was silently overwritten.
      const body2 = DEFAULT_EDIT_BODY.replace('Body.', 'Body v2 (unaware edit1 ever landed).');
      const bodyFile2 = join(repo.dir, '.scratch-body2.md');
      writeFileSync(bodyFile2, body2);

      assert.throws(
        () =>
          execFileSync('node', [repo.editPlan, '060', '--body', bodyFile2], {
            cwd: repo.dir,
            encoding: 'utf8',
          }),
        (e) => {
          assert.equal(e.status, 2, `expected exit 2\nstdout:${e.stdout}\nstderr:${e.stderr}`);
          assert.match(`${e.stdout || ''}${e.stderr || ''}`, /--base-sha/);
          return true;
        },
      );

      // The FIRST edit's content must survive untouched — the second, stale-authored edit
      // never landed (the exact content-loss the incident measured).
      repo.g('fetch', '-q', 'origin', 'master');
      const landed = repo.g('show', `origin/master:${repo.srcRel}`);
      assert.match(landed, /Body v1 \(first edit, adds a section\)\./, "edit1's content survives");
      assert.doesNotMatch(landed, /Body v2/, 'edit2 never landed — no silent drop of edit1');
    } finally {
      repo.cleanup();
    }
  },
);

// Plan 5387: stale-authored bodies must preserve the live plan's durable decisions.
test('bodyRegressions: stage lowering, every protected key, archive and permitted additions', () => {
  const rel = 'docs/superpowers/plans/ready/060-Infra-foo.md';
  const fm = (text) => `---\n${text}\n---\n`;
  assert.ok(
    bodyRegressions(fm('stage: specced'), fm('stage: stub'), { liveRel: rel }).some(
      (f) => f.kind === 'stage',
    ),
  );
  assert.ok(
    bodyRegressions(fm('stage: specced'), fm('summary: x'), { liveRel: rel }).some(
      (f) => f.kind === 'stage',
    ),
  );
  for (const key of PROTECTED_STAMP_KEYS)
    assert.ok(
      bodyRegressions(fm(`${key}: value`), fm('summary: x'), { liveRel: rel }).some(
        (f) => f.kind === 'key' && f.key === key,
      ),
      key,
    );
  assert.deepEqual(
    bodyRegressions(
      fm('unblock: ask') + '## Open questions for the operator\nQuestion',
      fm('priority: medium') + '## Problem\nNew',
      { liveRel: rel },
    ),
    [],
  );
  assert.deepEqual(
    bodyRegressions(
      fm('stage: specced'),
      fm('stage: specced\nspecReview: abc') + '## Session decisions\nAdded',
      { liveRel: rel },
    ),
    [],
  );
  assert.ok(
    bodyRegressions('', '', { liveRel: rel.replace('/ready/', '/archive/') }).some(
      (f) => f.kind === 'archive',
    ),
  );
});

test('bodyRegressions: protected heading stems normalize dates and dashes, and ignore fences', () => {
  for (const stem of [
    'Spec-pass verdict',
    'Spec-pass notes',
    'Spec-pass corrections',
    'Spec-pass verification',
    'Grill questions',
    'Files this plan changes',
    'Files this plan may change',
    'Session decisions',
    'Operator rulings',
    'Execution notes',
    'Execution notes for the drain',
    'Inherited premises',
  ]) {
    for (const suffix of [
      ' (2026-10-27)',
      ' — final adjudication',
      ' - final adjudication',
      ' (spec-pass 2026-10-25) — overrides',
      ' — final (2026-10-03)',
      ' (2026-10-25) (final) — overrides',
    ]) {
      const live = `## ${stem}${suffix}\nDecision\n`;
      assert.equal(bodyRegressions(live, '').filter((f) => f.kind === 'section').length, 1, live);
      assert.deepEqual(bodyRegressions(live, `## ${stem}\nKept`), []);
      assert.equal(bodyRegressions(live, `\`\`\`md\n## ${stem}\n\`\`\``).length, 1);
      assert.deepEqual(bodyRegressions(`\`\`\`md\n${live}\`\`\``, ''), []);
    }
  }
  assert.equal(bodyRegressions('## Spec-pass notes', '## Spec-pass verdict').length, 1);
  assert.deepEqual(bodyRegressions('## Execution notes', '## Execution notes for the drain'), []);
});

for (const [name, live, body, stem] of [
  [
    'nested ruling suffix dropped',
    '## Operator rulings (grill sitting (round 2))',
    '',
    'Operator rulings',
  ],
  [
    'dated verdict re-stamped',
    '## Spec-pass verdict 2026-10-10 (fable-5-1/high, against origin/master 77337cf14)',
    '## Spec-pass verdict 2026-10-27 (x)',
    null,
  ],
  ['indented bold verdict dropped', '  **Spec-pass verdict:** PASS', '', 'Spec-pass verdict'],
  ['short bold verdict becomes short H2', '**Spec verdict:** PASS', '## Spec verdict', null],
  [
    'short bold verdict becomes dated H2',
    '**Spec verdict:** PASS',
    '## Spec-pass verdict (2026-10-27)',
    null,
  ],
  [
    'execution notes gains drain suffix',
    '## Execution notes',
    '## Execution notes for the drain',
    null,
  ],
  [
    'notes dropped while verdict kept',
    '## Spec-pass notes (x)\n## Spec-pass verdict',
    '## Spec-pass verdict',
    'Spec-pass notes',
  ],
]) {
  test(`bodyRegressions: prefix stems — ${name}`, () => {
    assert.deepEqual(
      bodyRegressions(live, body),
      stem
        ? [
            {
              kind: 'section',
              section: stem,
              message: `dropped protected section: ${stem}`,
            },
          ]
        : [],
    );
  });
}

test('bodyRegressions: prefix boundaries, bare stems, and legacy marker forms', () => {
  for (const marker of ['## Spec pass verdict', '   **Spec pass verdict:** PASS', '## Spec-pass']) {
    const stem = marker === '## Spec-pass' ? 'Spec-pass' : 'Spec-pass verdict';
    assert.equal(bodyRegressions(marker, '')[0]?.section, stem);
    assert.deepEqual(bodyRegressions(marker, `## ${stem}`), []);
    assert.deepEqual(bodyRegressions('```md\n' + marker + '\n```', ''), []);
  }
  for (const marker of [
    '## Session decisionsX',
    '## Spec-passer notes',
    '    **Spec-pass verdict:** PASS',
  ]) {
    assert.deepEqual(bodyRegressions(marker, ''), []);
  }
  assert.deepEqual(bodyRegressions('## Spec-pass NOTES (x)', '## Spec-pass notes'), []);
});

for (const [name, markers, stem] of [
  ['dated spec passes', ['Spec-pass 2026-09-01 (a)', 'Spec-pass 2026-10-03 (b)'], 'Spec-pass 2026'],
  ['execution notes', ['Execution notes', 'Execution notes for the drain'], 'Execution notes'],
  ['verdict notes', ['Spec-pass verdict', 'Spec-pass verdict notes'], 'Spec-pass verdict'],
  [
    'verification notes',
    ['Spec-pass verification', 'Spec-pass verification notes'],
    'Spec-pass verification',
  ],
]) {
  test(`bodyRegressions: counts same-stem markers — ${name}`, () => {
    const live = markers.map((marker) => `## ${marker}`).join('\n');
    assert.deepEqual(bodyRegressions(live, `## ${markers[0]}`), [
      {
        kind: 'section',
        section: stem,
        message: `dropped protected section: ${stem} (1 of 2 kept)`,
      },
    ]);
    assert.deepEqual(bodyRegressions(live, ''), [
      { kind: 'section', section: stem, message: `dropped protected section: ${stem}` },
    ]);
  });

  test(`bodyRegressions: permits reordered and added same-stem markers — ${name}`, () => {
    const live = markers.map((marker) => `## ${marker}`).join('\n');
    const reordered = [...markers]
      .reverse()
      .map((marker) => `## ${marker}`)
      .join('\n');
    assert.deepEqual(bodyRegressions(live, reordered), []);
    assert.deepEqual(bodyRegressions(live, `${reordered}\n## ${markers[0]} extra`), []);
  });
}

test('bodyRegressions: singular operator ruling is protected and canonicalized', () => {
  for (const marker of ['## Operator ruling 2026-09-09', '## Operator ruling']) {
    assert.deepEqual(bodyRegressions(marker, ''), [
      {
        kind: 'section',
        section: 'Operator rulings',
        message: 'dropped protected section: Operator rulings',
      },
    ]);
    assert.deepEqual(bodyRegressions(marker, '## Operator rulings'), []);
  }
  assert.deepEqual(bodyRegressions('## Operator rulingX', ''), []);
});

test('bodyRegressions: legacy bold verdict is protected and can become an H2', () => {
  for (const marker of [
    '**Spec-pass verdict (2026-07-01):** PASS',
    '**Spec verdict:** PASS',
    '**Spec-pass verdict:** PASS',
  ]) {
    assert.deepEqual(
      bodyRegressions(marker, '').map((f) => f.kind),
      ['section'],
    );
    assert.deepEqual(bodyRegressions(marker, '## Spec-pass verdict\nPASS'), []);
    assert.deepEqual(bodyRegressions('## Spec-pass verdict\nPASS', marker), []);
    assert.deepEqual(bodyRegressions(marker, marker), []);
    assert.deepEqual(bodyRegressions('```md\n' + marker + '\n```', ''), []);
    assert.equal(bodyRegressions(marker, '```md\n' + marker + '\n```').length, 1);
  }
});

test('allow-regress: parsing and required reason validation', () => {
  assert.equal(
    parseEditArgs(['060', '--allow-regress', 'operator decision']).flags['allow-regress'],
    'operator decision',
  );
  assertAllowRegressOk({});
  assertAllowRegressOk({ 'allow-regress': 'operator decision' });
  for (const value of [undefined, '', '  ', '--dry'])
    assert.throws(() => assertAllowRegressOk({ 'allow-regress': value }), /--allow-regress/);
});

// Plan 5394: argv is the public seam, and bad grammar must stop before checkout writes.
test('strict argv: edit-plan refuses body with also and malformed override values', () => {
  const cli = fileURLToPath(new URL('./edit-plan.mjs', import.meta.url));
  for (const [args, message] of [
    [['050', '--body', 'body.md', '--also', '060'], /--body.*--also.*mutually exclusive/],
    [['050', '--body', 'body.md', '--claimed-override', '--dry'], /invalid --claimed-override/],
    [['050', '--body', 'body.md', '--claimed-override'], /--claimed-override.*non-empty/],
    [['050', '--find', 'x', '--replace', '', '--also', '--dry'], /invalid --also/],
  ]) {
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, message);
  }
});

// --- plan 5730: writers lose lifecycle keys ------------------------------------------------
// A ready/ plan that satisfies its residency (a parseable 💰 banner and a spec-review stamp),
// so the only refusal each case below can hit is the one it is about.
const COST_BANNER = '> 💰 **Cost forecast:** Cash $0 · Claude $0 — fixture.';
const READY_BODY = DEFAULT_EDIT_BODY.replace(
  '---\nsummary: Test plan for edit-plan FABLE- auto-stamp\n---',
  '---\nsummary: Test plan for edit-plan FABLE- auto-stamp\nstage: specced\nspecReview: abc1234\nspecReviewBy: test/high\n---',
)
  .replace(/^\*\*Status:\*\*.*\n\n/m, '')
  .replace('# 060-Infra-foo', `${COST_BANNER}\n\n# 060-Infra-foo`);
const runEdit = (repo, args) =>
  spawnSync(process.execPath, [repo.editPlan, '060', ...args], { cwd: repo.dir, encoding: 'utf8' });

test('edit-plan CLI: a --body that strips a ready/ plan of its 💰 banner is refused by board-write-gate residency (plan 5730)', () => {
  const repo = makeIsolatedRepo({ body: READY_BODY });
  try {
    const baseSha = repo.g('rev-parse', `HEAD:${repo.srcRel}`).trim();
    const bodyFile = join(repo.dir, '.scratch-body.md');
    writeFileSync(
      bodyFile,
      READY_BODY.replace(`${COST_BANNER}\n\n`, '').replace('Body.', 'Body v2.'),
    );
    const r = runEdit(repo, ['--body', bodyFile, '--base-sha', baseSha]);
    assert.notEqual(r.status, 0, r.stdout);
    assert.match(r.stderr, /board-write-gate residency/);
    assert.match(r.stderr, /Cost forecast/);
    repo.g('fetch', '-q', 'origin', 'master');
    assert.equal(repo.g('show', `origin/master:${repo.srcRel}`), READY_BODY, 'nothing written');
  } finally {
    repo.cleanup();
  }
});

test('edit-plan CLI: --find/--replace changing stage: or execModel: is refused naming the stamp tool; --allow-regress lets it through (plan 5730)', () => {
  const resetArgs = [
    '--find',
    'stage: specced',
    '--replace',
    'stage: stub',
    '--allow-regress',
    'operator asked for the stage reset',
  ];
  const repo = makeIsolatedRepo({ body: READY_BODY });
  try {
    const stage = runEdit(repo, ['--find', 'stage: specced', '--replace', 'stage: stub']);
    assert.notEqual(stage.status, 0, stage.stdout);
    assert.match(
      stage.stderr,
      /edit-plan: refusing to change lifecycle field stage \(specced → stub\) — it is owned by node scripts\/stamp-exec-model\.mjs; use that tool\. Override with --allow-regress "<reason>"\./,
    );
    const lane = runEdit(repo, [
      '--find',
      'stage: specced',
      '--replace',
      'stage: specced\nexecModel: sol',
    ]);
    assert.notEqual(lane.status, 0, lane.stdout);
    assert.match(
      lane.stderr,
      /refusing to change lifecycle field execModel \(\(absent\) → sol\) — it is owned by node scripts\/stamp-exec-model\.mjs/,
    );
    repo.g('fetch', '-q', 'origin', 'master');
    assert.equal(repo.g('show', `origin/master:${repo.srcRel}`), READY_BODY, 'nothing written');

    // plan 8296: a ready/ plan turned into a stub owes a review, so the ready check refuses it
    // even with --allow-regress; the override itself is shown on a waiting plan below.
    const ready = runEdit(repo, resetArgs);
    assert.notEqual(ready.status, 0, ready.stdout);
    assert.match(ready.stderr, /is no review of this text/);
    repo.g('fetch', '-q', 'origin', 'master');
    assert.equal(repo.g('show', `origin/master:${repo.srcRel}`), READY_BODY, 'nothing written');
  } finally {
    repo.cleanup();
  }

  const waiting = makeIsolatedRepo({ startFolder: 'waiting-operator', body: READY_BODY });
  try {
    const ok = runEdit(waiting, resetArgs);
    assert.equal(ok.status, 0, ok.stderr);
    waiting.g('fetch', '-q', 'origin', 'master');
    assert.match(waiting.g('show', `origin/master:${waiting.srcRel}`), /^stage: stub$/m);
    assert.match(
      waiting.g('log', '-1', '--format=%s', 'origin/master'),
      /\[allow-regress: operator asked for the stage reset\]/,
    );
  } finally {
    waiting.cleanup();
  }
});

// --- plan 5896: the plan tools tell the truth -----------------------------------------------

// S2: --also is repeatable (parse-flags multi mode); any other repeated value flag refuses.
test('parseEditArgs: --also repeats into a list; a repeated scalar flag refuses loudly (plan 5896 S2)', () => {
  const { flags } = parseEditArgs([
    '5819',
    '--find',
    'a',
    '--replace',
    'b',
    '--also',
    '5820',
    '--also',
    '5821',
    '--also',
    '5822',
  ]);
  assert.deepEqual(flags.also, ['5820', '5821', '5822']);
  assert.throws(
    () => parseEditArgs(['5819', '--find', 'a', '--find', 'b', '--replace', 'c']),
    /--find given more than once/,
  );
  assert.throws(
    () => parseEditArgs(['5819', '--body', 'x.md', '--message', 'a', '--message', 'b']),
    /--message given more than once/,
  );
});

const addPlans = (repo, plans) => {
  for (const [name, body] of Object.entries(plans))
    writeFileSync(join(repo.dir, 'docs/superpowers/plans/ready', name), body);
  repo.g('add', '-A');
  repo.g('commit', '-qm', 'more plans');
  repo.g('push', '-q', 'origin', 'master');
};

test('edit-plan CLI: three --also plans are all edited in one commit (plan 5896 S2)', () => {
  const repo = makeIsolatedRepo();
  try {
    const others = ['061-Infra-a.md', '062-Infra-b.md', '063-Infra-c.md'];
    addPlans(
      repo,
      Object.fromEntries(
        others.map((n) => [n, DEFAULT_EDIT_BODY.replace('060-Infra-foo', n.slice(0, -3))]),
      ),
    );
    const r = runEdit(repo, [
      '--find',
      'Body.',
      '--replace',
      'Body v2.',
      '--also',
      '061',
      '--also',
      '062',
      '--also',
      '063',
    ]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /061-Infra-a\.md \+ 062-Infra-b\.md \+ 063-Infra-c\.md/);
    repo.g('fetch', '-q', 'origin', 'master');
    for (const n of ['060-Infra-foo.md', ...others])
      assert.match(
        repo.g('show', `origin/master:docs/superpowers/plans/ready/${n}`),
        /^Body v2\.$/m,
        n,
      );
  } finally {
    repo.cleanup();
  }
});

// S1 + S5 on a phase2 store: a Status-only edit is pushed (the store keeps the authored tail),
// and an edit the store reduces to the stored text says so with both hashes.
test('edit-plan CLI on a phase2 store: a Status-only edit is pushed; a store-reduced no-op prints stored vs candidate hashes (plan 5896 S1/S5)', () => {
  const repo = makeIsolatedRepo();
  try {
    seedPlanStore(repo.dir);
    updatePlanStoreManifest(repo.dir, { phase2Complete: true, evidence: { fixture: true } });
    const stored = () => {
      repo.g('fetch', '-q', 'origin', 'refs/heads/coord/plans');
      return JSON.parse(repo.g('show', 'FETCH_HEAD:records/060.json')).text;
    };
    const tail = runEdit(repo, [
      '--find',
      'opened 2026-07-04.',
      '--replace',
      'rerun landed cd2824ef87d.',
    ]);
    assert.equal(tail.status, 0, tail.stderr);
    assert.match(tail.stdout, /committed \+ pushed/);
    assert.match(stored(), /^\*\*Status:\*\* 📋 READY — rerun landed cd2824ef87d\.$/m);
    // The token is the store's: a hand edit of it alone is reduced back, and the no-op names both hashes.
    const token = runEdit(repo, ['--find', '📋 READY', '--replace', '📋 SPECCED']);
    assert.equal(token.status, 0, token.stderr);
    assert.match(
      token.stdout,
      /already up to date \(no change to push; 060-Infra-foo\.md: stored [0-9a-f]{12} vs candidate [0-9a-f]{12}\)/,
    );
    const [, a, b] = token.stdout.match(/stored ([0-9a-f]{12}) vs candidate ([0-9a-f]{12})/);
    assert.notEqual(a, b, 'the candidate differed; the store reduced it');
  } finally {
    repo.cleanup();
  }
});

// plan 6765: an edit that rewrites the Blocked-by line of a waiting-blocked/ plan prints the waits
// the land step now reads (print only: the edit still lands, exit 0).
test('edit-plan CLI: a Blocked-by rewrite on a waiting-blocked/ plan prints the waits with lanes and a NOTE for a waiting-date/ blocker (plan 6765)', () => {
  const authored = `${DEFAULT_EDIT_BODY.replace('📋 READY', '⏳ WAITING-BLOCKED')}\n**Blocked-by:** plan 1823\n`;
  const repo = makeIsolatedRepo({ startFolder: 'waiting-blocked', body: authored });
  try {
    writeFileSync(join(repo.dir, 'docs/superpowers/plans/ready/1823-x.md'), DEFAULT_EDIT_BODY);
    writeFileSync(
      join(repo.dir, 'docs/superpowers/plans/waiting-date/3446-monthly.md'),
      DEFAULT_EDIT_BODY,
    );
    repo.g('add', 'docs/superpowers/plans');
    repo.g('commit', '-qm', 'seed blocker plans');
    repo.g('push', '-q', 'origin', 'master');
    const r = runEdit(repo, [
      '--find',
      '**Blocked-by:** plan 1823',
      '--replace',
      '**Blocked-by:** plan 1823 and plan 3446',
    ]);
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(
      r.stderr,
      /edit-plan: 060-Infra-foo\.md waits on 1823 \(ready\), 3446 \(waiting-date\); these are the ids/,
    );
    assert.match(
      r.stderr,
      /edit-plan: NOTE: blocker 3446 rests in waiting-date\/, so it reaches a land/,
    );
  } finally {
    repo.cleanup();
  }
});

// --- plan 6860: --unset, --skip-claimed, epic/epicStep as protected stamp keys --------------------

test('parseEditArgs/selectMode: --unset repeats, combines with --set and --also, and refuses body/find/mirror keys', () => {
  const a = parseEditArgs(['6860', '--unset', 'program', '--unset', 'x', '--also', '1', '2']).flags;
  assert.deepEqual(a.unset, ['program', 'x']);
  assert.deepEqual(a.also, ['1', '2']);
  assert.deepEqual(selectMode({ set: ['epic=none'], unset: ['program'] }), {
    mode: 'set',
    pairs: [{ key: 'epic', value: 'none' }],
    unsets: ['program'],
  });
  assert.deepEqual(selectMode({ unset: ['program'] }).pairs, []);
  for (const extra of [
    ['--body', 'x.md'],
    ['--find', 'a'],
    ['--base-sha', 'deadbeef'],
  ])
    assert.throws(
      () => parseEditArgs(['6860', '--unset', 'program', ...extra]),
      /mutually exclusive/,
      extra[0],
    );
  assert.throws(() => selectMode({ unset: ['program'], body: 'x.md' }), /cannot be combined/);
  assert.throws(() => selectMode({ unset: ['program', 'program'] }), /given twice/);
  assert.throws(() => selectMode({ unset: ['a b'] }), /--unset/);
  assert.throws(() => selectMode({ set: ['epic=x'], unset: ['epic'] }), /given together/);
  for (const key of ['blockedBy', 'blockedReason', 'blockedSince'])
    assert.throws(() => selectMode({ unset: [key] }), /generated mirror/, key);
  assert.throws(() => selectMode({ 'skip-claimed': true, body: 'x.md' }), /--skip-claimed/);
  assert.throws(
    () => selectMode({ 'skip-claimed': true, find: 'a', replace: 'b' }),
    /--skip-claimed/,
  );
  assert.equal(selectMode({ 'skip-claimed': true, unset: ['program'] }).mode, 'set');
});

test('PROTECTED_STAMP_KEYS: epic and epicStep are protected, so a body that drops them is a finding (plan 6860 S9)', () => {
  assert.ok(PROTECTED_STAMP_KEYS.has('epic') && PROTECTED_STAMP_KEYS.has('epicStep'));
  const rel = 'docs/superpowers/plans/ready/1-a.md';
  const live = '---\nsummary: x\nepic: uk-pages\nepicStep: 2\n---\n\nBody.\n';
  const body = '---\nsummary: x\n---\n\nBody.\n';
  assert.deepEqual(
    bodyRegressions(live, body, { liveRel: rel })
      .filter((x) => x.kind === 'key')
      .map((x) => x.key),
    ['epic', 'epicStep'],
  );
  assert.deepEqual(bodyRegressions(live, live, { liveRel: rel }), []);
});

const planWith = (n, extra = []) =>
  [
    '---',
    `summary: Test plan ${n}`,
    ...extra,
    '---',
    '',
    sw('> 🟩 **SEED-WRITE: no**'),
    '',
    '**Status:** 📋 READY — opened 2026-07-04.',
    '',
    `# ${n}-Infra-p${n}`,
    '',
    'Body.',
    '',
  ].join('\n');
const ME6860 = 'aaaaaaaa-1111-2222-3333-444444444444';
const OTHER6860 = 'ffffffff-0000-0000-0000-000000000000';
const runIn = (repo, args) => {
  const env = { ...process.env };
  for (const n of [
    'COORD_SESSION_ID',
    'CLAUDE_CODE_SESSION_ID',
    'CODEX_SESSION_ID',
    'CODEX_THREAD_ID',
    'GROK_SESSION_ID',
  ])
    delete env[n];
  const r = spawnSync(process.execPath, [repo.editPlan, ...args], {
    cwd: repo.dir,
    encoding: 'utf8',
    env: { ...env, CLAUDE_CODE_SESSION_ID: ME6860 },
  });
  return { code: r.status ?? 1, stdout: r.stdout || '', stderr: r.stderr || '' };
};
const tipOf = (repo) => {
  repo.g('fetch', '-q', 'origin', 'master');
  return repo.g('rev-parse', 'origin/master').trim();
};
const fileAt = (repo, name) => repo.g('show', `origin/master:docs/superpowers/plans/ready/${name}`);
const linesOf = (text, key) => text.split(/\r?\n/).filter((l) => l.startsWith(`${key}:`));
const pushClaim = (repo, planId, session) => {
  const msg = [
    `claim plan=${planId}`,
    `session=${session}`,
    'host=h',
    'iso=2026-07-19T00:00:00.000Z',
  ].join('\n');
  const sha = repo.g('commit-tree', '4b825dc642cb6eb9a060e54bf8d69288fbee4904', '-m', msg).trim();
  repo.g('push', '-q', 'origin', `${sha}:${claimRef(planId)}`);
};
// 061 and 062 carry `program:`; 062 also an epic; 063 has neither.
const seed6860 = (repo) =>
  addPlans(repo, {
    '061-Infra-p061.md': planWith('061', ['program: ie-market-entry']),
    '062-Infra-p062.md': planWith('062', ['program: ie-market-entry', 'epic: ie-market-entry']),
    '063-Infra-p063.md': planWith('063', []),
  });

test('edit-plan CLI --unset: removes the key from each plan that has it in one commit; a plan without it is unchanged (plan 6860 A19)', () => {
  const repo = makeIsolatedRepo();
  try {
    seed6860(repo);
    const before = Number(repo.g('rev-list', '--count', 'HEAD').trim());
    const r = runIn(repo, ['061', '--unset', 'program', '--also', '062', '063']);
    assert.equal(r.code, 0, r.stderr);
    repo.g('fetch', '-q', 'origin', 'master');
    assert.equal(Number(repo.g('rev-list', '--count', 'origin/master').trim()), before + 1);
    assert.deepEqual(linesOf(fileAt(repo, '061-Infra-p061.md'), 'program'), []);
    assert.deepEqual(linesOf(fileAt(repo, '062-Infra-p062.md'), 'program'), []);
    assert.deepEqual(linesOf(fileAt(repo, '062-Infra-p062.md'), 'epic'), ['epic: ie-market-entry']);
    assert.equal(fileAt(repo, '063-Infra-p063.md'), planWith('063', []));
    assert.equal(
      repo.g('log', '-1', '--format=%s', 'origin/master').trim(),
      'docs(plans): unset program on 061-Infra-p061.md and 2 more',
    );
    const tip = tipOf(repo);
    const again = runIn(repo, ['061', '--unset', 'program', '--also', '062']);
    assert.equal(again.code, 0, again.stderr);
    assert.match(again.stdout, /already up to date/);
    assert.equal(tipOf(repo), tip, 'no plan changed, nothing published');
  } finally {
    repo.cleanup();
  }
});

test('edit-plan CLI --unset combines with --set in one commit', () => {
  const repo = makeIsolatedRepo();
  try {
    seed6860(repo);
    const r = runIn(repo, [
      '061',
      '--set',
      'epic=ie-market-entry',
      '--unset',
      'program',
      '--also',
      '062',
    ]);
    assert.equal(r.code, 0, r.stderr);
    repo.g('fetch', '-q', 'origin', 'master');
    const a = fileAt(repo, '061-Infra-p061.md');
    assert.deepEqual(linesOf(a, 'epic'), ['epic: ie-market-entry']);
    assert.deepEqual(linesOf(a, 'program'), []);
    assert.equal(
      repo.g('log', '-1', '--format=%s', 'origin/master').trim(),
      'docs(plans): set epic=ie-market-entry and unset program on 061-Infra-p061.md and 1 more',
    );
  } finally {
    repo.cleanup();
  }
});

test('edit-plan CLI --unset: a lifecycle key is refused with the lifecycle message and a mirror key before any publish', () => {
  const repo = makeIsolatedRepo();
  try {
    addPlans(repo, {
      '061-Infra-p061.md': planWith('061', [
        'stage: specced',
        'specReview: abc1234',
        'specReviewBy: t/high',
      ]),
      '062-Infra-p062.md': planWith('062', ['epic: uk-pages', 'epicStep: 2']),
      '063-Infra-p063.md': planWith('063', ['program: old-prog', 'epicStep: 2']),
    });
    // review 3c33b2: a plan that ALREADY has an orphan epicStep takes an unrelated edit
    const unrelated = runIn(repo, ['063', '--unset', 'program']);
    assert.equal(unrelated.code, 0, unrelated.stderr);
    repo.g('fetch', '-q', 'origin', 'master');
    assert.deepEqual(linesOf(fileAt(repo, '063-Infra-p063.md'), 'program'), []);
    assert.deepEqual(linesOf(fileAt(repo, '063-Infra-p063.md'), 'epicStep'), ['epicStep: 2']);
    const tip = tipOf(repo);
    // review 491522: unsetting only `epic` would leave an orphan `epicStep:`; refused, nothing published
    const orphan = runIn(repo, ['062', '--unset', 'epic']);
    assert.notEqual(orphan.code, 0, orphan.stdout);
    assert.match(orphan.stderr, /epicStep/);
    assert.match(orphan.stderr, /--unset epicStep/);
    assert.equal(tipOf(repo), tip, 'orphan epicStep: nothing published');
    for (const key of ['stage', 'specReview']) {
      assert.ok(Object.hasOwn(LIFECYCLE_STAMP_OWNERS, key) || LIFECYCLE_STAMP_OWNERS.has?.(key));
      const r = runIn(repo, ['061', '--unset', key]);
      assert.notEqual(r.code, 0, key);
      assert.match(r.stderr, /lifecycle|stamp/i, `${key}: ${r.stderr}`);
      assert.equal(tipOf(repo), tip, `${key}: nothing published`);
    }
    const mirror = runIn(repo, ['061', '--unset', 'blockedBy']);
    assert.equal(mirror.code, 2, mirror.stderr);
    assert.match(mirror.stderr, /generated mirror/);
    assert.equal(tipOf(repo), tip);
    const both = runIn(repo, ['062', '--unset', 'epic', '--unset', 'epicStep']);
    assert.equal(both.code, 0, both.stderr);
    repo.g('fetch', '-q', 'origin', 'master');
    const after = fileAt(repo, '062-Infra-p062.md');
    assert.deepEqual(linesOf(after, 'epic'), []);
    assert.deepEqual(linesOf(after, 'epicStep'), []);
  } finally {
    repo.cleanup();
  }
});

test('edit-plan CLI --unset: a plan claimed by another session refuses (also via --also) unless --claimed-override; --skip-claimed skips it by name', () => {
  const repo = makeIsolatedRepo();
  try {
    seed6860(repo);
    pushClaim(repo, '062', OTHER6860);
    const tip = tipOf(repo);
    const refused = runIn(repo, ['061', '--unset', 'program', '--also', '062']);
    assert.equal(refused.code, 2, refused.stderr);
    assert.match(refused.stderr, /CLAIMED by session ffffffff-0000/);
    assert.equal(tipOf(repo), tip, 'the unclaimed primary was not written either');

    const skip = runIn(repo, ['061', '--unset', 'program', '--also', '062', '--skip-claimed']);
    assert.equal(skip.code, 0, skip.stderr);
    assert.match(skip.stdout, /skipped 062-Infra-p062\.md — claimed by session ffffffff-0000/);
    repo.g('fetch', '-q', 'origin', 'master');
    assert.deepEqual(linesOf(fileAt(repo, '061-Infra-p061.md'), 'program'), []);
    assert.deepEqual(linesOf(fileAt(repo, '062-Infra-p062.md'), 'program'), [
      'program: ie-market-entry',
    ]);

    const ok = runIn(repo, [
      '062',
      '--unset',
      'program',
      '--claimed-override',
      'program tag retired',
    ]);
    assert.equal(ok.code, 0, ok.stderr);
    repo.g('fetch', '-q', 'origin', 'master');
    assert.deepEqual(linesOf(fileAt(repo, '062-Infra-p062.md'), 'program'), []);
    assert.match(
      repo.g('log', '-1', '--format=%s', 'origin/master'),
      /\[claimed-override: program tag retired\]/,
    );
  } finally {
    repo.cleanup();
  }
});

test('edit-plan CLI --skip-claimed: a claimed PRIMARY is skipped and the remaining plans still go; all claimed refuses', () => {
  const repo = makeIsolatedRepo();
  try {
    addPlans(repo, {
      '061-Infra-p061.md': planWith('061', ['program: a']),
      '062-Infra-p062.md': planWith('062', ['program: a']),
      '063-Infra-p063.md': planWith('063', ['program: a']),
    });
    pushClaim(repo, '061', OTHER6860);
    const r = runIn(repo, ['061', '--unset', 'program', '--also', '062', '063', '--skip-claimed']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /skipped 061-Infra-p061\.md/);
    repo.g('fetch', '-q', 'origin', 'master');
    assert.deepEqual(linesOf(fileAt(repo, '061-Infra-p061.md'), 'program'), ['program: a']);
    assert.deepEqual(linesOf(fileAt(repo, '062-Infra-p062.md'), 'program'), []);
    assert.deepEqual(linesOf(fileAt(repo, '063-Infra-p063.md'), 'program'), []);
    const tip = tipOf(repo);
    const none = runIn(repo, ['061', '--unset', 'program', '--skip-claimed']);
    assert.equal(none.code, 2, none.stderr);
    assert.match(none.stderr, /every named plan is claimed/);
    assert.equal(tipOf(repo), tip);
    const both = runIn(repo, [
      '061',
      '--unset',
      'program',
      '--skip-claimed',
      '--claimed-override',
      'r',
    ]);
    assert.equal(both.code, 0, both.stderr);
    assert.doesNotMatch(both.stdout, /skipped/);
  } finally {
    repo.cleanup();
  }
});

for (const [key, before, after] of [
  ['spendYesCash', '150', '200'],
  ['spendYesClaude', '150', '200'],
  ['spendYesOn', '2026-11-29', '2026-11-30'],
]) {
  test(`edit-plan refuses --body adding, changing or dropping ${key}`, () => {
    const stamped = (value) =>
      READY_BODY.replace('stage: specced', `stage: specced\n${key}: ${value}`);
    for (const [original, replacement] of [
      [READY_BODY, stamped(before)],
      [stamped(before), stamped(after)],
      [stamped(before), READY_BODY],
    ]) {
      const repo = makeIsolatedRepo({ body: original });
      try {
        const baseSha = repo.g('rev-parse', `HEAD:${repo.srcRel}`).trim();
        const bodyFile = join(repo.dir, '.scratch-body.md');
        writeFileSync(bodyFile, replacement);
        const res = runEdit(repo, [
          '--body',
          bodyFile,
          '--base-sha',
          baseSha,
          '--allow-frontmatter-drop',
        ]);
        assert.notEqual(res.status, 0, res.stdout);
        assert.match(res.stderr, /node scripts\/stamp-spend-yes\.mjs/);
      } finally {
        repo.cleanup();
      }
    }
  });
}

// plan 8838: no flag waives the operator's yes for paid runs.
for (const [key, before, after] of [
  ['paidRunYesUsd', '45', '450'],
  ['paidRunYesSek', '400', '4000'],
  ['paidRunYesOn', '2026-12-20', '2026-12-26'],
]) {
  test(`edit-plan refuses to add, change or remove ${key}, with and without --allow-regress`, () => {
    const stamped = (value) =>
      READY_BODY.replace('stage: specced', `stage: specced\n${key}: ${value}`);
    const fenceless = READY_BODY.replace(/^---\n[\s\S]*?\n---\n/, '');
    for (const [original, edits] of [
      [
        READY_BODY,
        [
          ['--set', `${key}=${after}`],
          ['--find', 'summary: Test', '--replace', `${key}: ${after}\nsummary: Test`],
          ['--body', stamped(after)],
        ],
      ],
      [
        stamped(before),
        [
          ['--set', `${key}=${after}`],
          ['--unset', key],
          ['--find', `${key}: ${before}`, '--replace', `${key}: ${after}`],
          ['--body', stamped(after)],
          ['--body', READY_BODY],
          ['--body', fenceless, '--allow-frontmatter-drop'],
        ],
      ],
    ]) {
      const repo = makeIsolatedRepo({ body: original });
      try {
        const baseSha = repo.g('rev-parse', `HEAD:${repo.srcRel}`).trim();
        for (const edit of edits) {
          const args = [...edit];
          if (args[0] === '--body') {
            const bodyFile = join(repo.dir, '.scratch-body.md');
            writeFileSync(bodyFile, args[1]);
            args.splice(1, 1, bodyFile, '--base-sha', baseSha);
          }
          const what = `${edit[0]} ${edit[1].slice(0, 40)}`;
          const plain = runEdit(repo, args);
          assert.notEqual(plain.status, 0, `${what}: ${plain.stdout}`);
          const waived = runEdit(repo, [...args, '--allow-regress', 'operator said so']);
          assert.notEqual(waived.status, 0, `${what}: ${waived.stdout}`);
          assert.match(waived.stderr, /owned by node scripts\/stamp-spend-yes\.mjs/, what);
          assert.doesNotMatch(waived.stderr, /Override with/, what);
        }
        repo.g('fetch', '-q', 'origin', 'master');
        assert.equal(repo.g('show', `origin/master:${repo.srcRel}`), original);
      } finally {
        repo.cleanup();
      }
    }
  });
}

test('edit-plan refuses --set spendYesClaude', () => {
  const repo = makeIsolatedRepo({ body: READY_BODY });
  try {
    const res = runEdit(repo, ['--set', 'spendYesClaude=150']);
    assert.notEqual(res.status, 0, res.stdout);
    assert.match(res.stderr, /node scripts\/stamp-spend-yes\.mjs/);
  } finally {
    repo.cleanup();
  }
});

// plan 8995: no flag waives the yes for a paid AI key, and a second line cannot hide behind the first.
test('edit-plan refuses every change to a paid AI key yes, with and without --allow-regress', () => {
  const lines =
    'paidAiKeyYesId: "533-00112233445566aa"\npaidAiKeyYesOn: "2026-12-26T09:00:00Z"\n' +
    'paidAiKeyYesNames: "anthropic:ANTHROPIC_API_KEY_HOME"\npaidAiKeyYesTool: "backend/scripts/x.py"\n' +
    'paidAiKeyYesSource: "the operator"\npaidAiKeyYesUntil: "2026-12-28T17:00:00Z[UTC]"\n';
  const stamped = READY_BODY.replace('stage: specced\n', `stage: specced\n${lines}`);
  for (const [original, edits] of [
    [
      READY_BODY,
      [
        ['--find', 'summary: Test', '--replace', `${lines}summary: Test`],
        ['--body', stamped],
      ],
    ],
    [
      stamped,
      [
        ['--set', 'paidAiKeyYesTool=backend/scripts/y.py'],
        ['--unset', 'paidAiKeyYesUntil'],
        ['--find', '2026-12-28T17', '--replace', '2027-12-28T17'],
        [
          '--find',
          'summary: Test',
          '--replace',
          'paidAiKeyYesTool: "backend/scripts/y.py"\nsummary: Test',
        ],
        [
          '--find',
          'summary: Test',
          '--replace',
          'PaidAIKeyYesTool: "backend/scripts/y.py"\nsummary: Test',
        ],
        ['--body', READY_BODY],
        ['--body', READY_BODY.replace(/^---\n[\s\S]*?\n---\n/, ''), '--allow-frontmatter-drop'],
      ],
    ],
  ]) {
    const repo = makeIsolatedRepo({ body: original });
    try {
      const baseSha = repo.g('rev-parse', `HEAD:${repo.srcRel}`).trim();
      for (const edit of edits) {
        const args = [...edit];
        if (args[0] === '--body') {
          const bodyFile = join(repo.dir, '.scratch-body.md');
          writeFileSync(bodyFile, args[1]);
          args.splice(1, 1, bodyFile, '--base-sha', baseSha);
        }
        const what = `${edit[0]} ${edit.at(-1).slice(0, 60)}`;
        assert.notEqual(runEdit(repo, args).status, 0, what);
        const waived = runEdit(repo, [...args, '--allow-regress', 'operator said so']);
        assert.notEqual(waived.status, 0, what);
        assert.match(waived.stderr, /stamp-spend-yes\.mjs --paid-key/, what);
        assert.doesNotMatch(waived.stderr, /Override with/, what);
      }
      repo.g('fetch', '-q', 'origin', 'master');
      assert.equal(repo.g('show', `origin/master:${repo.srcRel}`), original);
    } finally {
      repo.cleanup();
    }
  }
});

test('draft advice leaves the newly discussed plan in pending until moved explicitly', (t) => {
  const repo = makeIsolatedRepo({ startFolder: 'pending-approval', body: DEFAULT_EDIT_BODY });
  t.after(() => repo.cleanup());
  const result = execFileSync(
    process.execPath,
    [
      repo.editPlan,
      '060',
      '--find',
      'Body.',
      '--replace',
      '## Still open with the operator\n- Name?',
    ],
    { cwd: repo.dir, encoding: 'utf8' },
  );
  assert.match(result, /move-plan.mjs 060 drafts/);
  assert.match(repo.g('show', 'origin/master:' + repo.srcRel), /Name\?/);
});
