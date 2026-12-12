// Shared fixtures for the paired and daily-only test siblings (plan 5687).

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isolatedRepoFactory } from './isolated-plan-repo.mjs';
import { MUTATION_BANNER_LABEL } from '../coord/build-index-lib.mjs';
import { trackedMkdtempSync } from './tracked-tmpdir.mjs';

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

export {
  mkdtempSync,
  sw,
  DEFAULT_EDIT_BODY,
  makeIsolatedRepo,
  installOneShotSiblingStampHook,
  stampFrontmatterLine,
  pushSiblingCommit,
};
