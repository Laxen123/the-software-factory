// scripts/edit-plan.test.mjs (plan 533, Task 1)
// Unit tests for edit-plan's pure logic: arg parsing, mode selection, and the literal
// find→replace transform. The git/coordWrite integration (resolve on $MAIN → freshen →
// commit → push) is exercised by the live tooling, not re-mocked here — same split as
// move-plan.test / coord-config.test.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { updatePlanStoreManifest } from './plan-store-ref.mjs'; // front-door-ok: plan 5518 prescribes flipping the retired-view manifest in fixtures.
import { isolatedRepoFactory, seedPlanStore } from '../test-helpers/isolated-plan-repo.mjs';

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
import { MUTATION_BANNER_LABEL } from './build-index-lib.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';
import { formatContents } from './format-transform.mjs';

const mkdtempSync = trackedMkdtempSync();
// plan 3958: this module ships as-is into the public coord-kit, so MUTATION_BANNER_LABEL
// resolves to the kit's neutral 'DATA-WRITE' default there, not vetapp's real 'SEED-WRITE' row —
// every fixture below that hardcodes the literal banner text runs through this helper instead.
// Identity function on vetapp itself (where the label really is 'SEED-WRITE').
const sw = (s) => s.replaceAll('SEED-WRITE', MUTATION_BANNER_LABEL);

for (const name of [
  'COORD_SESSION_ID',
  'CLAUDE_CODE_SESSION_ID',
  'CODEX_SESSION_ID',
  'CODEX_THREAD_ID',
  'GROK_SESSION_ID',
])
  delete process.env[name];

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

test('applyFindReplace: first occurrence only by default', () => {
  assert.equal(applyFindReplace('a X a X a', 'X', 'Y', false), 'a Y a X a');
});

test('applyFindReplace: --all replaces every occurrence', () => {
  assert.equal(applyFindReplace('a X a X a', 'X', 'Y', true), 'a Y a Y a');
});

test('applyFindReplace: replacement is literal — $& / $1 not interpreted', () => {
  // String#replace with a string pattern would expand `$&`; the function replacer must not.
  assert.equal(applyFindReplace('hello', 'hello', '$& world', false), '$& world');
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

// ---------------------------------------------------------------------------------------
// plan 1362 (D2) — edit-plan auto-stamps the FABLE- filename segment as part of the SAME
// coordWrite commit when an edit ADDS execModel: sol to a plan's frontmatter. Full
// subprocess/coordWrite integration test — the isolated-repo harness is the shared
// test-helpers/isolated-plan-repo.mjs scaffold (bare origin + clone + the whole scripts/
// tool tree copied in, since resyncIndex spawns the COPY's own build-index.mjs).

const DEFAULT_EDIT_BODY = [
  '---',
  'summary: Test plan for edit-plan FABLE- auto-stamp',
  '---',
  '',
  sw('> 🟩 **SEED-WRITE: no**'),
  '',
  '**Status:** 📋 READY — opened 2026-07-04.',
  '',
  '# 060-Infra-foo',
  '',
  'Body.',
  '',
].join('\n');

// The shared isolated-plan-repo scaffold with this suite's defaults baked in; the
// `editPlan` key is the COPIED tool inside the temp repo (run that copy, never the
// real tool).
const makeIsolatedRepo = isolatedRepoFactory({
  prefix: 'editplan-iso',
  basename: '060-Infra-foo.md',
  body: DEFAULT_EDIT_BODY,
  tools: { editPlan: 'edit-plan.mjs' },
});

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
      [repo.editPlan, '060', '--body', bodyFile, '--base-sha', baseSha],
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
      [repo.editPlan, '060', '--find', 'execModel: sonet', '--replace', 'execModel: claude'],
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
      [repo.editPlan, '060', '--body', bodyFile, '--base-sha', baseSha],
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

// plan 1642: install a pre-push hook that fires ONCE — before our own push, a "sibling"
// session clones origin, stamps the SAME plan file's frontmatter (adds `<stampLine>` right
// after the opening `---` fence), commits, and pushes — forcing our push to fail non-ff and
// triggering coordWrite's retry. Mirrors installOneShotNonFfHook above, but the sibling's
// edit lands on OUR EXACT pathspec (not a neutral file), simulating the 2026-07-09 plan-1635
// incident (a parallel session's spec-pass stamp landing between our base-read and our push).
function installOneShotSiblingStampHook(dir, origin, planRelPath, stampLine) {
  const posix = (p) => p.replace(/\\/g, '/');
  const hooksDir = join(dir, '.git', 'hooks');
  mkdirSync(hooksDir, { recursive: true });
  const sentinel = join(dir, '.git', 'nonff-stamp-fired');
  const fixture = join(dir, '.git', 'sibling-stamp.mjs');
  writeFileSync(
    fixture,
    [
      "import { execFileSync } from 'node:child_process';",
      "import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';",
      "import { tmpdir } from 'node:os';",
      "import { join } from 'node:path';",
      "for (const k of ['GIT_DIR','GIT_WORK_TREE','GIT_INDEX_FILE','GIT_OBJECT_DIRECTORY','GIT_COMMON_DIR','GIT_NAMESPACE','GIT_PREFIX']) delete process.env[k];",
      'const origin = process.argv[2];',
      'const rel = process.argv[3];',
      'const stampLine = process.argv[4];',
      "const sib = mkdtempSync(join(tmpdir(), 'editplan-stamp-sib-'));",
      // --config core.autocrlf=false at CLONE time (not after — the checkout already
      // happened by then): a plain `git clone` on this Windows host can pick up an
      // ambient global core.autocrlf=true and check the plan file out with CRLF line
      // endings, silently breaking a literal '\\n' match below.
      "execFileSync('git', ['clone', '-q', '--config', 'core.autocrlf=false', origin, sib]);",
      "execFileSync('git', ['-C', sib, 'config', 'user.email', 'sib@t.t']);",
      "execFileSync('git', ['-C', sib, 'config', 'user.name', 'sib']);",
      'const abs = join(sib, rel);',
      "const before = readFileSync(abs, 'utf8');",
      // \\r?\\n so this is robust even if autocrlf still slipped through.
      "const after = before.replace(/---\\r?\\n/, '---\\n' + stampLine + '\\n');",
      'writeFileSync(abs, after);',
      "execFileSync('git', ['-C', sib, 'add', rel]);",
      "execFileSync('git', ['-C', sib, 'commit', '-qm', 'sibling spec-pass stamp']);",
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
      `  '${posix(process.execPath)}' '${posix(fixture)}' '${posix(origin)}' '${posix(planRelPath)}' '${stampLine}' || exit 1`,
      'fi',
      'exit 0',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
}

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
      [repo.editPlan, '060', '--body', bodyFile, '--base-sha', baseSha],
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

// ---------------------------------------------------------------------------------------
// plan 1642 review fix [A]/[B]/[D]/[E] — xhigh review of the plan-1642 stale-base guard.

// A "sibling session" pushes straight to `origin` — never touching `dir`'s own local
// master branch/working tree, mirroring mainDir's deliberate "never auto-synced" invariant
// the module header describes.
// Insert one frontmatter line into a plan file ON DISK, whatever line endings that checkout used.
// Git for Windows ships `core.autocrlf = true` in its SYSTEM gitconfig
// (C:/Program Files/Git/etc/gitconfig), so EVERY repo on a Windows box — including the throwaway
// clones these fixtures make — has CRLF in the working tree while the committed blob stays LF. A
// fixture that pattern-matches a literal '---\n' therefore matches nothing there and silently
// writes the file back unchanged: the mutation the test's premise depends on never happens, the
// sibling commit carries only the OTHER change beside it, and the assertion that was supposed to
// fire has nothing to fire on. That is a Linux-green / Windows-red shape (measured 2026-08-17: the
// plan-3244 case (b) test landed green on a cloud drain and then failed every local land's battery
// on `Missing expected exception`), so the no-op is asserted away rather than left to line endings.
function stampFrontmatterLine(file, line) {
  const before = readFileSync(file, 'utf8');
  const eol = before.includes('\r\n') ? '\r\n' : '\n';
  const after = before.replace(`---${eol}`, `---${eol}${line}${eol}`);
  assert.notEqual(
    after,
    before,
    `fixture: stamping "${line}" into ${file} changed nothing — no frontmatter fence found ` +
      `for ${JSON.stringify(eol)} line endings`,
  );
  writeFileSync(file, after);
}

function pushSiblingCommit(origin, mutateFn, message) {
  const sib = mkdtempSync(join(tmpdir(), 'editplan-sib2-'));
  execFileSync('git', ['clone', '-q', origin, sib]);
  execFileSync('git', ['-C', sib, 'config', 'user.email', 'sib@t.t']);
  execFileSync('git', ['-C', sib, 'config', 'user.name', 'sib']);
  mutateFn(sib);
  execFileSync('git', ['-C', sib, 'add', '-A']);
  execFileSync('git', ['-C', sib, 'commit', '-qm', message]);
  execFileSync('git', ['-C', sib, 'push', '-q', 'origin', 'master']);
  rmSync(sib, { recursive: true, force: true });
}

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
          execFileSync('node', [repo.editPlan, '060', '--body', bodyFile, '--base-sha', baseSha], {
            cwd: repo.dir,
            encoding: 'utf8',
          }),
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
      [repo.editPlan, '061', '--body', bodyFile, '--base-sha', baseSha],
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
