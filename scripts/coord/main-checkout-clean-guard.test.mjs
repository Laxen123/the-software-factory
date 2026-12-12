import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
// scripts/main-checkout-clean-guard.test.mjs — plan 977 Tier 1 (main-checkout
// cleanliness guard). `scripts/hooks/main-checkout-clean-guard.sh` is the PreToolUse
// Edit|Write|NotebookEdit hook (MultiEdit retired, plan 1862) that DENIES an edit to
// a non-allowlisted, non-gitignored path on the shared MAIN checkout (forcing it
// into a worktree), so loose dirt can't wedge coord/land ops (the plan-956 / plan-961
// incidents; plan 1862 closes the bare/slash-less file_path fail-open gap).
//
// Like worktree-guard.sh / worktree-owner-guard.sh, "deny" is the permissionDecision
// JSON on stdout and the hook always exits 0; "allow" is empty stdout. Tests spawn
// the REAL hook against throwaway git repos so check-ignore / repo-root resolution
// run for real. The shared allowlist is asserted via the exported decide()/classify.

import { test } from 'node:test';
import { EPIC_FOLDER } from './epic-file.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decide, repoRootOf } from './main-checkout-clean-guard.mjs';
import { repoRootFrom } from './scripts-anchor.mjs';
import {
  classifyAllowlist,
  isCommitSafe,
  normalizeRel,
  splitByClass,
} from './main-checkout-allowlist.mjs';
import { bashExe, shellEnv } from './sh-exec.mjs';
import { scriptFile } from '../test-helpers/repo-script-path.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';
import { runHookCounting } from '../test-helpers/hook-process-count.mjs';

const mkdtempSync = trackedMkdtempSync();

const REPO = repoRootFrom(dirname(fileURLToPath(import.meta.url))); // scripts/coord/ -> repo root
const HOOK = join(REPO, 'scripts', 'hooks', 'main-checkout-clean-guard.sh');

const DENY = /"permissionDecision":\s*"deny"/;
const isDenied = (out) => DENY.test(out);

// A throwaway git repo with a .gitignore (so check-ignore has something to match).
function makeProject() {
  const proj = mkdtempSync(join(tmpdir(), 'mccg-'));
  const env = { ...process.env };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete env[k];
  // This git-init is load-bearing: the project's own nearest `.git` shadows any
  // `.git` above tmpdir() (for example, a sandbox may have `/tmp/.git`).
  spawnSync('git', ['-C', proj, 'init', '-q', '-b', 'master'], { env });
  writeFileSync(join(proj, '.gitignore'), '.scratch/\noutput/\nnode_modules/\n');
  return { proj, env };
}

// Run the REAL hook with a PreToolUse Edit payload pointing at `file`. `cwd`
// mirrors the payload's own cwd field (defaults to the project root, matching a
// real session whose cwd IS the checkout) — plan 1862 cwd-resolution.
function runGuard({ proj, env, file, extraEnv = {}, raw, cwd = proj }) {
  const input =
    raw !== undefined
      ? raw
      : JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: file }, cwd });
  // bashExe() rather than a bare 'bash' (plan 3219): the bare name resolves only under Git
  // Bash, so this file spawn-errored when the battery ran from PowerShell.
  const res = spawnSync(bashExe(), [HOOK], {
    cwd: proj,
    encoding: 'utf8',
    input,
    // Pin the guard's "own repo" to the temp project so its cross-repo skip treats
    // these temp-repo paths as in-scope (a spawned hook would otherwise resolve its
    // root to the real repo and skip every temp path as cross-repo). extraEnv wins.
    env: shellEnv({ ...env, MCCG_HOOK_ROOT: proj, ...extraEnv }, [], { name: 'bash' }),
  });
  return { code: res.status, out: res.stdout, stderr: res.stderr };
}

// ── DENY: non-allowlisted, non-ignored paths on the main checkout ──────────────

for (const rel of ['backend/src/foo.ts', 'frontend/src/app/page.tsx', 'scripts/x.mjs']) {
  test(`main-checkout code path is DENIED: ${rel}`, () => {
    const { proj, env } = makeProject();
    const { out, code } = runGuard({ proj, env, file: join(proj, ...rel.split('/')) });
    assert.equal(isDenied(out), true, `must block ${rel}; got:\n${out}`);
    assert.equal(code, 0, 'hook always exits 0');
  });
}

test('a NEW non-allowlisted doc on main (docs/research/**) is DENIED', () => {
  const { proj, env } = makeProject();
  const { out } = runGuard({ proj, env, file: join(proj, 'docs', 'research', '2026-x.md') });
  assert.equal(isDenied(out), true, `new research doc on main must block; got:\n${out}`);
});

test('CLAUDE.md on main is ALLOWED (plan 5079: same-turn ruling prose is doc-class)', () => {
  const { proj, env } = makeProject();
  const { out } = runGuard({ proj, env, file: join(proj, 'CLAUDE.md') });
  assert.equal(isDenied(out), false, `CLAUDE.md on main must pass; got:\n${out}`);
});

// ── ALLOW: worktree, allowlisted bookkeeping, gitignored, env escape ───────────

test('a write INSIDE .claude/worktrees/<slug>/ is ALLOWED', () => {
  const { proj, env } = makeProject();
  const f = join(proj, '.claude', 'worktrees', 'slug-1', 'backend', 'src', 'foo.ts');
  const { out } = runGuard({ proj, env, file: f });
  assert.equal(isDenied(out), false, `worktree edit must be allowed; got:\n${out}`);
});

for (const rel of [
  'docs/superpowers/plans/in-progress/977-x.md',
  'docs/superpowers/specs/2026-x.md',
  'docs/superpowers/batches/proposed.md',
  'docs/superpowers/batches/batch-x/batch.md',
  `${EPIC_FOLDER}/some-epic.md`,
  'docs/handoff/board.md',
  'docs/handoff/sessions/2026-06-22-session-1.md',
  'docs/INDEX.md',
  'wiki/foo.md',
  'WIKI.md',
]) {
  test(`allowlisted DOC on main is ALLOWED: ${rel}`, () => {
    const { proj, env } = makeProject();
    const { out } = runGuard({ proj, env, file: join(proj, ...rel.split('/')) });
    assert.equal(isDenied(out), false, `${rel} must be allowed; got:\n${out}`);
  });
}

for (const rel of ['.claude/settings.json', '.claude/settings.local.json']) {
  test(`allowlisted CONFIG on main is ALLOWED (Tier 1 edit): ${rel}`, () => {
    const { proj, env } = makeProject();
    const { out } = runGuard({ proj, env, file: join(proj, ...rel.split('/')) });
    assert.equal(isDenied(out), false, `${rel} must be allowed; got:\n${out}`);
  });
}

for (const rel of ['.scratch/notes.txt', 'output/report.txt', 'node_modules/x/index.js']) {
  test(`gitignored path on main is ALLOWED (never dirties the tree): ${rel}`, () => {
    const { proj, env } = makeProject();
    const { out } = runGuard({ proj, env, file: join(proj, ...rel.split('/')) });
    assert.equal(isDenied(out), false, `${rel} must be allowed; got:\n${out}`);
  });
}

test('CLEAN_MAIN_AUTHORIZED=1 lets a main-checkout code edit through', () => {
  const { proj, env } = makeProject();
  const { out } = runGuard({
    proj,
    env,
    file: join(proj, 'backend', 'src', 'foo.ts'),
    extraEnv: { CLEAN_MAIN_AUTHORIZED: '1' },
  });
  assert.equal(isDenied(out), false, `escape must allow the edit; got:\n${out}`);
});

test('a code path in a DIFFERENT repo than the guard owns is ALLOWED (cross-repo skip)', () => {
  const { proj, env } = makeProject();
  // Point the guard's "own repo" at a sibling dir, so proj's code path is cross-repo.
  const other = mkdtempSync(join(tmpdir(), 'mccg-other-'));
  const { out } = runGuard({
    proj,
    env,
    file: join(proj, 'backend', 'src', 'foo.ts'),
    extraEnv: { MCCG_HOOK_ROOT: other },
  });
  assert.equal(isDenied(out), false, `cross-repo edit must be allowed; got:\n${out}`);
});

// ── Robustness ────────────────────────────────────────────────────────────────

test('a malformed (non-JSON) payload is NOT denied and exits 0 (fail-open)', () => {
  const { proj, env } = makeProject();
  const { out, code } = runGuard({ proj, env, raw: 'not json at all' });
  assert.equal(isDenied(out), false, 'malformed payload must not be denied');
  assert.equal(code, 0, 'hook exits 0 on a malformed payload');
});

test('an empty file_path is NOT denied (non-file tool / fail-open)', () => {
  const { proj, env } = makeProject();
  const { out } = runGuard({ proj, env, raw: JSON.stringify({ tool_input: {} }) });
  assert.equal(isDenied(out), false, 'no file_path must not be denied');
});

test('a backslash (Windows) main-checkout code path still DENIES', () => {
  const { proj, env } = makeProject();
  const winFile = join(proj, 'backend', 'src', 'foo.ts').replace(/\//g, '\\');
  const { out } = runGuard({ proj, env, file: winFile });
  assert.equal(isDenied(out), true, `backslash code path must block; got:\n${out}`);
});

test('the deny output is valid JSON', () => {
  const { proj, env } = makeProject();
  const { out } = runGuard({ proj, env, file: join(proj, 'backend', 'src', 'foo.ts') });
  const m = out.match(/\{"hookSpecificOutput".*\}/s);
  assert.ok(m, 'deny JSON present');
  assert.doesNotThrow(() => JSON.parse(m[0]), 'deny output must be valid JSON');
});

test('neither the hook nor the module shells out to jq (fails open when jq missing)', () => {
  const stripComments = (code) =>
    code
      .split('\n')
      .filter((l) => !/^\s*(#|\/\/)/.test(l))
      .join('\n');
  for (const f of [
    HOOK,
    join(REPO, 'scripts', 'coord', 'main-checkout-clean-guard.mjs'), // the implementation, never the root shim
    scriptFile('main-checkout-allowlist.mjs', join(REPO, 'scripts')),
  ]) {
    assert.ok(!/\bjq\b/.test(stripComments(readFileSync(f, 'utf8'))), `${f} must not use jq`);
  }
});

// ── Pure-unit coverage of decide() + the shared classifier ────────────────────

test('repoRootOf(): finds the nearest .git ancestor', () => {
  const { proj } = makeProject();
  assert.equal(repoRootOf(join(proj, 'a', 'b', 'c.ts')), normalizeRel(proj));
});

test('repoRootOf(): returns null when no ancestor has .git', () => {
  // A leading slash is drive-rooted on win32 and POSIX-rooted elsewhere. The walk
  // stops when slicing that slash produces an empty string, before testing `/`.
  const syntheticRoot = `/nonexistent-mccg-${randomUUID()}`;
  assert.equal(
    existsSync(syntheticRoot),
    false,
    'the synthetic root must not exist or the no-repo precondition is invalid',
  );
  assert.equal(repoRootOf(`${syntheticRoot}/a/b/c.ts`), null);
});

test('decide(): worktree / allowlisted / ignored / code (isIgnored injected)', () => {
  // Root the synthetic paths in a real temp repo (so repoRootOf finds a .git) whose
  // path does NOT contain `.claude/worktrees/` — this test file itself lives inside a
  // worktree, so using its own dir as root would hit the worktree-exemption for every
  // path. repoRootOf must find a real .git, so git-init the temp dir.
  const { proj } = makeProject();
  const f = (rel) => join(proj, ...rel.split('/'));
  const never = () => false;
  const always = () => true;
  // A worktree path is exempt regardless of root (string match on the path).
  assert.equal(
    decide({ filePath: f('.claude/worktrees/s/backend/x.ts'), isIgnored: never }).allow,
    true,
  );
  assert.equal(decide({ filePath: f('docs/INDEX.md'), isIgnored: never }).allow, true);
  assert.equal(decide({ filePath: f('backend/src/x.ts'), isIgnored: always }).allow, true); // ignored
  assert.equal(decide({ filePath: f('backend/src/x.ts'), isIgnored: never }).allow, false); // code
  assert.equal(
    decide({ filePath: f('backend/src/x.ts'), cleanAuthorized: true, isIgnored: never }).allow,
    true,
  );
  assert.equal(decide({ filePath: '', isIgnored: never }).allow, true); // no path
  // hookRoot == file's repo → gated (deny); hookRoot != file's repo → cross-repo allow.
  assert.equal(
    decide({ filePath: f('backend/src/x.ts'), hookRoot: proj, isIgnored: never }).allow,
    false,
  );
  assert.equal(
    decide({ filePath: f('backend/src/x.ts'), hookRoot: '/some/other/repo', isIgnored: never })
      .allow,
    true,
  );
});

test('plan 7000: the MAIN guard denies the old epic folder and names its replacement', () => {
  const { proj, env } = makeProject();
  const { out } = runGuard({
    proj,
    env,
    file: join(proj, 'docs', 'superpowers', 'epics', 'some-epic.md'),
  });
  assert.ok(isDenied(out), out);
  assert.match(out, new RegExp(`${EPIC_FOLDER.replaceAll('.', '\\.')}/`));
  assert.equal(classifyAllowlist('docs/superpowers/epics/some-epic.md'), 'other');
  assert.equal(classifyAllowlist('docs/superpowers/epics/sub/x.md'), 'other');
  assert.equal(classifyAllowlist('docs/superpowers/epics/x.mjs'), 'other');
});

test('plan 7366: the MAIN guard denies the retired numbered epic folder', () => {
  const { proj, env } = makeProject();
  const { out } = runGuard({
    proj,
    env,
    file: join(proj, 'docs/superpowers/plans/2.epics/some-epic.md'),
  });
  assert.ok(isDenied(out), out);
  assert.match(out, new RegExp(`${EPIC_FOLDER.replaceAll('.', '\\.')}/`));
});

test('plan 7366: retired numbered epic paths are not commit-safe docs', () => {
  const paths = [
    'docs/superpowers/plans/FOG.md',
    `${EPIC_FOLDER}/some-epic.md`,
    'docs/superpowers/plans/2.epics/foo.md',
    'docs/superpowers/plans/2.epics/helper.mjs',
  ];
  assert.deepEqual(
    paths.map((path) => [path, classifyAllowlist(path), isCommitSafe(path)]),
    [
      [paths[0], 'doc', true],
      [paths[1], 'doc', true],
      [paths[2], 'other', false],
      [paths[3], 'other', false],
    ],
  );
});

test('classifyAllowlist keeps scripts in the numbered epic folder in other', () => {
  const script = `${EPIC_FOLDER}/x.mjs`;
  assert.equal(classifyAllowlist(script), 'other');
  assert.equal(isCommitSafe(script), false);
});

test('classifyAllowlist keeps nested Markdown in the numbered epic folder in other', () => {
  const nested = `${EPIC_FOLDER}/sub/x.md`;
  assert.equal(classifyAllowlist(nested), 'other');
  assert.equal(isCommitSafe(nested), false);
});

test('classifyAllowlist keeps top-level epic Markdown in doc', () => {
  const epic = `${EPIC_FOLDER}/uk-prices.md`;
  assert.equal(classifyAllowlist(epic), 'doc');
  assert.equal(isCommitSafe(epic), true);
});

test('classifyAllowlist: plan 5400 Group B admits country docs, account-state and the config-key files', () => {
  assert.equal(classifyAllowlist('docs/countries/dk.md'), 'doc');
  assert.equal(classifyAllowlist('scripts/account-state.json'), 'config');
  // look-alikes stay code
  assert.equal(classifyAllowlist('docs/countries/x.mjs'), 'other');
  assert.equal(classifyAllowlist('docs/countries/sub/x.md'), 'other');
  assert.equal(classifyAllowlist('scripts/account-state.mjs'), 'other');
  // a file named in coord.config.json mainCheckoutConfigPaths classes config, only when passed in
  const ledger = 'backend/data/record-corrections/ledger.json';
  assert.equal(classifyAllowlist(ledger), 'other');
  assert.equal(classifyAllowlist(ledger, { configPaths: [ledger] }), 'config');
  assert.equal(
    classifyAllowlist('backend/data/record-corrections/x.json', { configPaths: [ledger] }),
    'other',
  );
  assert.deepEqual(
    splitByClass(['docs/countries/dk.md', 'scripts/account-state.json', ledger, 'scripts/x.mjs'], {
      configPaths: [ledger],
    }),
    {
      doc: ['docs/countries/dk.md'],
      config: ['scripts/account-state.json', ledger],
      other: ['scripts/x.mjs'],
    },
  );
});

test('classifyAllowlist: doc vs config vs other', () => {
  assert.equal(classifyAllowlist('docs/superpowers/plans/x.md'), 'doc');
  assert.equal(classifyAllowlist('docs/superpowers/batches/proposed.md'), 'doc'); // plan 1497
  assert.equal(classifyAllowlist('wiki/y.md'), 'doc');
  assert.equal(classifyAllowlist('docs/runbooks/branch-hygiene.md'), 'doc'); // plan 2692
  assert.equal(classifyAllowlist('docs/runbooks/topics/example.md'), 'doc'); // nested page, not $-anchored at depth 1
  // plan 2692: `.md` ONLY — the committed executable under runbooks stays worktree-only.
  assert.equal(classifyAllowlist('docs/runbooks/cloud-drain-setup-script.sh'), 'other');
  assert.equal(classifyAllowlist('.claude/settings.json'), 'config');
  assert.equal(classifyAllowlist('.claude/settings.local.json'), 'config'); // editable on master
  // Plan 3765: hook logic left .claude/ for scripts/hooks/, so a hook is ordinary app
  // source now — 'other', worktree-only, exactly like any other scripts/ module.
  assert.equal(classifyAllowlist('scripts/hooks/z.sh'), 'other');
  assert.equal(classifyAllowlist('scripts/hooks/lib/loader-common.mjs'), 'other');
  assert.equal(classifyAllowlist('backend/src/x.ts'), 'other');
  assert.equal(classifyAllowlist('docs/research/x.md'), 'other');
  // plan 5079: the prose operator rulings land on master the same turn is doc-class
  assert.equal(classifyAllowlist('CLAUDE.md'), 'doc');
  assert.equal(classifyAllowlist('docs/coord/land-spine.md'), 'doc');
  assert.equal(classifyAllowlist('docs/coord/cut-worktree.sh'), 'other');
  assert.equal(classifyAllowlist('docs/PIPELINE.md'), 'doc');
  assert.equal(classifyAllowlist('docs/FEATURES.md'), 'doc');
  assert.equal(classifyAllowlist('output/reports/2026-10-20-x.md'), 'doc');
  assert.equal(classifyAllowlist('output/reports/x/probe.mjs'), 'other');
  // review 7043d2 / 906d1e / cdbbae: only prose and image extensions ride; any executable or data
  // file under reports (a .bash script, an extensionless tool, a frozen .json input) stays 'other'
  assert.equal(classifyAllowlist('output/reports/x/rebuild.bash'), 'other');
  assert.equal(classifyAllowlist('output/reports/x/run'), 'other');
  assert.equal(classifyAllowlist('output/reports/x/results-full-run.json'), 'other');
  // delta review 97b999: a .txt there can be a script (a committed .ts.txt harness), so it stays out
  assert.equal(classifyAllowlist('output/reports/x/harness.ts.txt'), 'other');
  assert.equal(classifyAllowlist('output/reports/x/verdict.html'), 'doc');
  assert.equal(classifyAllowlist('output/reports/x/shot.png'), 'doc');
  assert.equal(classifyAllowlist('backend/data/price-outreach/responses.json'), 'other');
});

test('isCommitSafe: doc + settings.local.json yes; settings.json/hooks/code no', () => {
  assert.equal(isCommitSafe('docs/superpowers/plans/x.md'), true);
  assert.equal(isCommitSafe('wiki/y.md'), true);
  assert.equal(isCommitSafe('docs/runbooks/branch-hygiene.md'), true); // plan 2692
  assert.equal(isCommitSafe('docs/runbooks/cloud-drain-setup-script.sh'), false); // executable, not prose
  assert.equal(isCommitSafe('.claude/settings.local.json'), true);
  assert.equal(isCommitSafe('.claude/settings.json'), false); // half-edited main settings breaks every session
  assert.equal(isCommitSafe('scripts/hooks/z.sh'), false);
  assert.equal(isCommitSafe('backend/src/x.ts'), false);
});

// ── Plan 1862: bare/slash-less file_path fail-open gap + mangled-scratchpad deny ──
//
// Root cause (verified against the 2026-07 auto-park stashes): a mangled absolute
// scratchpad path (colon → U+F03A, every separator stripped) arrives as a SINGLE
// slash-less filename. repoRootOf() can't walk a directory it was never given, so
// decide() failed OPEN (reason: no-repo) and the write landed in the repo root.
// Fix: resolve a relative/slash-less file_path against the payload's own cwd BEFORE
// classification, and give the mangled shape its own dedicated deny message.

const MANGLED_COLON = '\uF03A'; // the observed ":" replacement glyph

test('decide(): a bare (slash-less) filename + cwd=main checkout is DENIED', () => {
  const { proj } = makeProject();
  const never = () => false;
  const res = decide({
    filePath: 'flat-name-no-slashes.txt',
    cwd: proj,
    hookRoot: proj,
    isIgnored: never,
  });
  assert.equal(res.allow, false, 'a bare filename resolved against a main-checkout cwd must deny');
});

test('decide(): a bare (slash-less) filename + cwd=worktree is ALLOWED (worktree exemption)', () => {
  const { proj } = makeProject();
  const never = () => false;
  const wtCwd = join(proj, '.claude', 'worktrees', 'some-slug');
  const res = decide({
    filePath: 'flat-name-no-slashes.txt',
    cwd: wtCwd,
    hookRoot: proj,
    isIgnored: never,
  });
  assert.equal(res.allow, true, 'a bare filename resolved against a worktree cwd must allow');
  assert.equal(res.reason, 'worktree');
});

test('decide(): mangled U+F03A scratchpad name + cwd=main checkout is DENIED with the dedicated reason', () => {
  const { proj } = makeProject();
  const never = () => false;
  const mangled = `C${MANGLED_COLON}UsersOperatorAppDataLocalTempclaudeC--repo-slugsession-idscratchpaddiff.txt`;
  const res = decide({ filePath: mangled, cwd: proj, hookRoot: proj, isIgnored: never });
  assert.equal(res.allow, false);
  assert.equal(res.reason, 'mangled-scratchpad');
});

test('decide(): a genuine outside-repo absolute path is ALLOWED unchanged (cwd present but irrelevant)', () => {
  const { proj } = makeProject();
  const never = () => false;
  // Inject the no-repo condition because tmpdir() may itself sit under a `.git`.
  const res = decide({
    filePath: join(tmpdir(), 'mccg-outside-x.ts'),
    cwd: proj,
    hookRoot: proj,
    isIgnored: never,
    repoRootOf: () => null,
  });
  assert.equal(res.allow, true, 'an absolute path with no repo ancestor must stay fail-open');
  assert.equal(res.reason, 'no-repo');
});

test('decide(): a bare filename with NO cwd still fails OPEN (unchanged fail-open path)', () => {
  const never = () => false;
  const res = decide({ filePath: 'flat-name-no-slashes.txt', isIgnored: never }); // no cwd
  assert.equal(res.allow, true, 'missing cwd must preserve the original fail-open behavior');
  assert.equal(res.reason, 'no-repo');
});

test('the five anonymized auto-park stash-accident filenames all DENY when replayed (plan 1862 DoD)', () => {
  const { proj } = makeProject();
  const never = () => false;
  const REPO_SLUG = 'C--Users-operator-Work-project';
  const names = [
    `C${MANGLED_COLON}UsersOperatorAppDataLocalTempclaude${REPO_SLUG}fb9b6d23-0d7a-43db-9c43-8409b9d4d1e7scratchpaddiff.txt`,
    `C${MANGLED_COLON}UsersOperatorAppDataLocalTempclaude${REPO_SLUG}fb9b6d23-0d7a-43db-9c43-8409b9d4d1e7scratchpadlib_artefacts.diff`,
    `C${MANGLED_COLON}UsersOperatorAppDataLocalTempclaude${REPO_SLUG}fb9b6d23-0d7a-43db-9c43-8409b9d4d1e7scratchpaddiff.patch`,
    `C${MANGLED_COLON}UsersOperatorAppDataLocalTempclaude${REPO_SLUG}5b6ea533-10b5-432e-9b72-6afeb5dc281cscratchpadcode_diff.txt`,
    `C${MANGLED_COLON}UsersOperatorAppDataLocalTempclaude${REPO_SLUG}5b6ea533-10b5-432e-9b72-6afeb5dc281cscratchpadconsensus.diff`,
  ];
  let mangledReasonCount = 0;
  for (const name of names) {
    const res = decide({ filePath: name, cwd: proj, hookRoot: proj, isIgnored: never });
    assert.equal(res.allow, false, `must deny ${name}`);
    if (res.reason === 'mangled-scratchpad') mangledReasonCount += 1;
  }
  assert.equal(
    mangledReasonCount,
    names.length,
    'every replayed accident must carry the dedicated mangled-path reason',
  );
});

test('[e2e] a bare filename write with cwd=main checkout is DENIED', () => {
  const { proj, env } = makeProject();
  const { out } = runGuard({ proj, env, file: 'flat-name-no-slashes.txt', cwd: proj });
  assert.equal(isDenied(out), true, `bare filename on main must deny; got:\n${out}`);
});

test('[e2e] a bare filename write with cwd=worktree is ALLOWED (worktree exemption honors cwd)', () => {
  const { proj, env } = makeProject();
  const wtCwd = join(proj, '.claude', 'worktrees', 'slug-2');
  const { out } = runGuard({ proj, env, file: 'flat-name-no-slashes.txt', cwd: wtCwd });
  assert.equal(isDenied(out), false, `bare filename under a worktree cwd must allow; got:\n${out}`);
});

test('[e2e] a mangled U+F03A scratchpad name is DENIED with the dedicated message', () => {
  const { proj, env } = makeProject();
  const mangled = `C${MANGLED_COLON}UsersOperatorAppDataLocalTempclaudeC--repo-slugsession-idscratchpaddiff.txt`;
  const { out } = runGuard({ proj, env, file: mangled, cwd: proj });
  assert.equal(isDenied(out), true, `mangled name must deny; got:\n${out}`);
  assert.match(
    out,
    /MANGLED scratchpad path/,
    `must carry the dedicated mangled-path message; got:\n${out}`,
  );
});

// ── Review fixes (sonnet-review pass on plan 1862, 2026-07-15) ─────────────────

test('[e2e] a NotebookEdit call (tool_input.notebook_path, not file_path) on main is DENIED', () => {
  const { proj, env } = makeProject();
  const notebookPath = join(proj, 'backend', 'scripts', 'analysis.ipynb');
  const raw = JSON.stringify({
    tool_name: 'NotebookEdit',
    tool_input: { notebook_path: notebookPath, cell_id: 'abc', new_source: 'print(1)' },
    cwd: proj,
  });
  const { out } = runGuard({ proj, env, raw });
  assert.equal(isDenied(out), true, `NotebookEdit write on main must deny; got:\n${out}`);
});

test('[e2e] a NotebookEdit call inside a worktree is ALLOWED', () => {
  const { proj, env } = makeProject();
  const notebookPath = join(proj, '.claude', 'worktrees', 'slug-3', 'analysis.ipynb');
  const raw = JSON.stringify({
    tool_name: 'NotebookEdit',
    tool_input: { notebook_path: notebookPath, cell_id: 'abc', new_source: 'print(1)' },
    cwd: proj,
  });
  const { out } = runGuard({ proj, env, raw });
  assert.equal(isDenied(out), false, `NotebookEdit inside a worktree must allow; got:\n${out}`);
});

test('decide(): cross-repo compare tolerates a differently-cased hookRoot on win32 (drive-letter casing)', () => {
  const { proj } = makeProject();
  const never = () => false;
  // Simulate a git-bash/MSYS session reporting a lowercase-drive-letter cwd/hookRoot
  // against this module's own (typically uppercase) resolved path.
  const lowerCasedRoot = proj.charAt(0).toLowerCase() + proj.slice(1);
  const res = decide({
    filePath: join(proj, 'backend', 'src', 'x.ts'),
    hookRoot: lowerCasedRoot,
    isIgnored: never,
  });
  if (process.platform === 'win32') {
    assert.equal(
      res.allow,
      false,
      'a case-differing but identical root must still be treated as the SAME repo (gated, not cross-repo)',
    );
  } else {
    // Off win32 the comparison stays case-sensitive by design; this just documents that.
    assert.ok(res.reason === 'cross-repo' || res.allow === false);
  }
});

test('decide(): mangled name still gets the dedicated reason when cwd is a NESTED subdirectory', () => {
  const { proj } = makeProject();
  const never = () => false;
  const nestedCwd = join(proj, 'backend', 'scripts'); // not the repo root
  const mangled = `C${MANGLED_COLON}UsersOperatorAppDataLocalTempclaudeC--repo-slugsession-idscratchpaddiff.txt`;
  const res = decide({ filePath: mangled, cwd: nestedCwd, hookRoot: proj, isIgnored: never });
  assert.equal(res.allow, false);
  assert.equal(
    res.reason,
    'mangled-scratchpad',
    'basename-based detection must fire even though rel carries leading directory segments from a nested cwd',
  );
});

test('decide(): a colon-DROPPED (not U+F03A-substituted) mangled name hits the regex-fallback branch', () => {
  const { proj } = makeProject();
  const never = () => false;
  const droppedColon =
    'CUsersOperatorAppDataLocalTempclaudeC--repo-slugsession-idscratchpaddiff.txt';
  const res = decide({ filePath: droppedColon, cwd: proj, hookRoot: proj, isIgnored: never });
  assert.equal(res.allow, false);
  assert.equal(
    res.reason,
    'mangled-scratchpad',
    'the Temp...claude...scratchpad regex fallback (no U+F03A present) must still produce the dedicated reason',
  );
});

// ── plan 6928 S5: process starts of the hook script ────────────────────────────

const COUNT_NAMES = ['node', 'dirname', 'git', 'cat'];

function countRun({ proj, env, file, extraEnv = {} }) {
  return runHookCounting({
    hook: HOOK.replaceAll('\\', '/'),
    input: JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: file }, cwd: proj }),
    cwd: proj,
    prepareCwd: () => {},
    env: { ...env, MCCG_HOOK_ROOT: proj, ...extraEnv },
    names: COUNT_NAMES,
    label: 'main-checkout-clean-guard.sh',
  });
}

test('plan 6928: no dirname starts on a denied or an allowed payload; one ordinary payload starts exactly one node', () => {
  const { proj, env } = makeProject();
  const denied = countRun({ proj, env, file: join(proj, 'backend', 'src', 'foo.ts') });
  assert.equal(isDenied(denied.stdout), true);
  assert.equal(denied.count('dirname'), 0, denied.starts.join(','));
  assert.equal(denied.count('node'), 1, denied.starts.join(','));
  const allowed = countRun({ proj, env, file: join(proj, 'CLAUDE.md') });
  assert.equal(isDenied(allowed.stdout), false);
  assert.equal(allowed.count('dirname'), 0, allowed.starts.join(','));
  assert.equal(allowed.count('node'), 1, allowed.starts.join(','));
});

test('plan 6928: CLEAN_MAIN_AUTHORIZED=1 starts no process and answers as before (empty, exit 0)', () => {
  const { proj, env } = makeProject();
  const r = countRun({
    proj,
    env,
    file: join(proj, 'backend', 'src', 'foo.ts'),
    extraEnv: { CLEAN_MAIN_AUTHORIZED: '1' },
  });
  assert.deepEqual(r.starts, []);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  // The same payload through the real hook gives the same answer.
  const plain = runGuard({
    proj,
    env,
    file: join(proj, 'backend', 'src', 'foo.ts'),
    extraEnv: { CLEAN_MAIN_AUTHORIZED: '1' },
  });
  assert.equal(plain.out, '');
  assert.equal(plain.code, 0);
});
