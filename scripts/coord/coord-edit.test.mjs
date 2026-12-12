import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
// scripts/coord-edit.test.mjs  (plan 646, T2)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseCoordEditArgs, coordEdit, captureEdit, assertNoCorruption } from './coord-edit.mjs';
import { COORD_TRAILER, git as rawGit } from './coord-git.mjs';
import { nulBytes as nul } from './corruption-guard.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();

// plan 338: clear inherited GIT_* so `git -C <tmpdir>` honours the temp repo even when
// this suite runs inside a git hook (which exports those vars and would redirect temp-repo
// ops onto the real repo — shared user.name corruption + junk commits).
for (const k of [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
])
  delete process.env[k];

// --- arg parsing --------------------------------------------------------------
test('parseCoordEditArgs collects multiple --paths, --message, and --dry', () => {
  const a = parseCoordEditArgs([
    '--paths',
    'docs/INDEX.md',
    'handoff.md',
    '--message',
    'm',
    '--dry',
  ]);
  assert.deepEqual(a.paths, ['docs/INDEX.md', 'handoff.md']);
  assert.equal(a.flags.message, 'm');
  assert.equal(a.flags.dry, true);
});

test('parseCoordEditArgs rejects an unknown flag', () => {
  assert.throws(() => parseCoordEditArgs(['--paths', 'x', '--bogus']), /unknown flag --bogus/);
});

test('parseCoordEditArgs: bare and single-dash tokens keep the historical paths hint', () => {
  assert.throws(
    () => parseCoordEditArgs(['stray.md']),
    /unexpected argument "stray\.md" \(paths go after --paths\)/,
  );
  // pre-1769 a single-dash token OUTSIDE a --paths run fell to the same branch as a bare
  // positional — pinned (inside a --paths run it is collected as a path, then as now)
  assert.throws(
    () => parseCoordEditArgs(['-z', '--paths', 'x']),
    /unexpected argument "-z" \(paths go after --paths\)/,
  );
  assert.deepEqual(parseCoordEditArgs(['--paths', 'x', '-z']).paths, ['x', '-z']);
});

// --- real-git harness: bare origin + a work clone (acts as $MAIN on master) ----
function makeBareOrigin(seed = {}) {
  const root = mkdtempSync(join(tmpdir(), 'coord-edit-'));
  const origin = join(root, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'master', origin]);
  const dir = join(root, 'work');
  execFileSync('git', ['clone', '-q', origin, dir]);
  const g = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
  g('config', 'user.email', 'work@t.t');
  g('config', 'user.name', 'work');
  g('config', 'commit.gpgsign', 'false');
  g('config', 'core.autocrlf', 'false');
  for (const [f, content] of Object.entries(seed)) writeFileSync(join(dir, f), content);
  writeFileSync(join(dir, 'base.txt'), 'base\n');
  // plan 989/1286: ignore a coord-checkout (older coord tools create
  // .claude/coord-worktree under the clone) so status/clean assertions never see it —
  // mirrors the real repo's .gitignore.
  writeFileSync(join(dir, '.gitignore'), '.claude/\n');
  g('add', '-A');
  g('commit', '-qm', 'base');
  g('push', '-q', 'origin', 'master');
  g('branch', '--set-upstream-to=origin/master', 'master');
  return { root, dir, origin, g, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function cloneOf(origin, name = 'sib') {
  const dir = mkdtempSync(join(dirname(origin), `${name}-`));
  // -c core.autocrlf=false at CLONE time: the checkout happens during clone, so setting it
  // afterward would leave a CRLF worktree vs LF blobs → phantom "modified" dirt on Windows.
  execFileSync('git', ['clone', '-q', '-c', 'core.autocrlf=false', origin, dir]);
  execFileSync('git', ['-C', dir, 'config', 'user.email', `${name}@t.t`]);
  execFileSync('git', ['-C', dir, 'config', 'user.name', name]);
  execFileSync('git', ['-C', dir, 'config', 'commit.gpgsign', 'false']);
  return dir;
}

const showOrigin = (dir, path) =>
  execFileSync('git', ['-C', dir, 'show', `origin/master:${path}`], { encoding: 'utf8' });

// --- capture + land -----------------------------------------------------------
test('coordEdit lands a hand-authored tracked-file edit with a Coord-Write trailer', () => {
  const s = makeBareOrigin({ 'doc.md': 'line1\nline2\n' });
  try {
    writeFileSync(join(s.dir, 'doc.md'), 'line1\nEDITED\n'); // the hand edit
    const res = coordEdit(s.dir, { relPaths: ['doc.md'], message: 'docs: edit doc' });
    assert.ok(!res.noop && res.attempts >= 1);
    s.g('fetch', '-q', 'origin', 'master');
    assert.equal(showOrigin(s.dir, 'doc.md'), 'line1\nEDITED\n', 'edit landed on origin');
    const msg = s.g('log', '-1', '--format=%B', 'origin/master');
    assert.match(msg, new RegExp(`${COORD_TRAILER}: coord-edit`));
    assert.equal(s.g('status', '--porcelain').trim(), '', 'working tree clean after land');
  } finally {
    s.cleanup();
  }
});

test('coordEdit throws NO_CHANGES when the pathspec has no uncommitted edit', () => {
  const s = makeBareOrigin({ 'doc.md': 'x\n' });
  try {
    assert.throws(
      () => coordEdit(s.dir, { relPaths: ['doc.md'], message: 'm' }),
      /no uncommitted changes/,
    );
  } finally {
    s.cleanup();
  }
});

// --- plan 1634: NUL-corruption guard -------------------------------------------

test('coordEdit refuses (CORRUPTED_PREIMAGE) when the working copy is zero-filled', () => {
  const s = makeBareOrigin({ 'doc.md': 'line1\nline2\n' });
  try {
    writeFileSync(join(s.dir, 'doc.md'), nul(6)); // disk-zeroed, not a real edit
    assert.throws(
      () => coordEdit(s.dir, { relPaths: ['doc.md'], message: 'm' }),
      (e) => e.code === 'CORRUPTED_PREIMAGE' && /doc\.md/.test(e.message),
    );
    // Never captured/applied/landed: origin is untouched.
    assert.equal(showOrigin(s.dir, 'doc.md'), 'line1\nline2\n');
  } finally {
    s.cleanup();
  }
});

test('coordEdit refuses when a text file flips to binary vs its HEAD baseline', () => {
  const s = makeBareOrigin({ 'doc.md': 'line1\nline2\n' });
  try {
    writeFileSync(join(s.dir, 'doc.md'), `line1${nul(1)}CORRUPT`);
    assert.throws(
      () => coordEdit(s.dir, { relPaths: ['doc.md'], message: 'm' }),
      (e) => e.code === 'CORRUPTED_PREIMAGE',
    );
  } finally {
    s.cleanup();
  }
});

test('assertNoCorruption is a no-op for an ordinary uncorrupted edit', () => {
  const s = makeBareOrigin({ 'doc.md': 'line1\n' });
  try {
    writeFileSync(join(s.dir, 'doc.md'), 'line1\nline2\n');
    assert.doesNotThrow(() => assertNoCorruption(s.dir, ['doc.md'], {}));
  } finally {
    s.cleanup();
  }
});

test('coord-edit CLI --dry exits 3 with a corruption message on a zero-filled working copy', () => {
  const s = makeBareOrigin({ 'doc.md': 'line1\n' });
  try {
    writeFileSync(join(s.dir, 'doc.md'), nul(3));
    // plan 1739: fileURLToPath, NOT URL.pathname + a drive-letter strip —
    // pathname keeps percent-encoding, so a checkout path with a space
    // ("98 Hobby") yielded a %20 module path that doesn't exist and the CLI
    // exited 1 (module not found) instead of 3 on every such host.
    const modPath = fileURLToPath(new URL('./coord-edit.mjs', import.meta.url));
    let threw = null;
    try {
      execFileSync(process.execPath, [modPath, '--paths', 'doc.md', '--message', 'm', '--dry'], {
        cwd: s.dir,
        encoding: 'utf8',
      });
    } catch (e) {
      threw = e;
    }
    assert.ok(threw, 'CLI should exit non-zero');
    assert.equal(threw.status, 3);
    assert.match(threw.stderr, /corruption-guard/);
    assert.match(threw.stderr, /doc\.md/);
  } finally {
    s.cleanup();
  }
});

test('coordEdit lands a normal edit fine when nothing is corrupted', () => {
  const s = makeBareOrigin({ 'doc.md': 'a\n' });
  try {
    writeFileSync(join(s.dir, 'doc.md'), 'b\n');
    const res = coordEdit(s.dir, { relPaths: ['doc.md'], message: 'm' });
    assert.ok(!res.noop);
    assert.equal(showOrigin(s.dir, 'doc.md'), 'b\n');
  } finally {
    s.cleanup();
  }
});

// --- freshen-then-reapply: a sibling's edit to ANOTHER file is absorbed --------
test('coordEdit freshens onto a sibling commit then replays the patch (both land)', () => {
  const s = makeBareOrigin({ 'doc.md': 'ours-base\n' });
  try {
    // a sibling lands an unrelated file on origin BEFORE we run
    const sib = cloneOf(s.origin);
    writeFileSync(join(sib, 'sibling.txt'), 'theirs\n');
    execFileSync('git', ['-C', sib, 'add', 'sibling.txt']);
    execFileSync('git', ['-C', sib, 'commit', '-qm', 'sibling']);
    execFileSync('git', ['-C', sib, 'push', '-q', 'origin', 'master']);

    writeFileSync(join(s.dir, 'doc.md'), 'ours-EDITED\n'); // our hand edit on a stale base
    coordEdit(s.dir, { relPaths: ['doc.md'], message: 'docs: edit doc' });

    s.g('fetch', '-q', 'origin', 'master');
    assert.equal(showOrigin(s.dir, 'doc.md'), 'ours-EDITED\n', 'our edit landed');
    assert.equal(showOrigin(s.dir, 'sibling.txt'), 'theirs\n', "sibling's file survived");
  } finally {
    s.cleanup();
  }
});

// --- 3-way merge: a sibling edit to OTHER lines of the SAME file is preserved --
test('coordEdit 3-way-merges a sibling edit to other lines of the same file', () => {
  const s = makeBareOrigin({ 'doc.md': 'L1\nL2\nL3\nL4\nL5\n' });
  try {
    const sib = cloneOf(s.origin);
    writeFileSync(join(sib, 'doc.md'), 'S1\nL2\nL3\nL4\nL5\n'); // sibling edits L1
    execFileSync('git', ['-C', sib, 'commit', '-aqm', 'sibling edits L1']);
    execFileSync('git', ['-C', sib, 'push', '-q', 'origin', 'master']);

    writeFileSync(join(s.dir, 'doc.md'), 'L1\nL2\nL3\nL4\nW5\n'); // we edit L5 (other lines)
    coordEdit(s.dir, { relPaths: ['doc.md'], message: 'docs: edit L5' });

    s.g('fetch', '-q', 'origin', 'master');
    assert.equal(
      showOrigin(s.dir, 'doc.md'),
      'S1\nL2\nL3\nL4\nW5\n',
      'both the sibling L1 edit and our L5 edit are present',
    );
  } finally {
    s.cleanup();
  }
});

// --- conflict: a sibling edit to the SAME line fails LOUD, leaves the tree clean
test('coordEdit fails with PATCH_CONFLICT when a sibling edited the same line', () => {
  const s = makeBareOrigin({ 'doc.md': 'L1\nL2\nL3\n' });
  try {
    const sib = cloneOf(s.origin);
    writeFileSync(join(sib, 'doc.md'), 'L1\nSIBLING\nL3\n'); // sibling edits L2
    execFileSync('git', ['-C', sib, 'commit', '-aqm', 'sibling edits L2']);
    execFileSync('git', ['-C', sib, 'push', '-q', 'origin', 'master']);

    writeFileSync(join(s.dir, 'doc.md'), 'L1\nOURS\nL3\n'); // we ALSO edit L2 → conflict
    let err;
    try {
      coordEdit(s.dir, { relPaths: ['doc.md'], message: 'docs: edit L2' });
    } catch (e) {
      err = e;
    }
    assert.ok(err, 'expected a throw');
    assert.equal(err.code, 'PATCH_CONFLICT');
    // plan 1286 / 5400: the hand edit SURVIVES in $MAIN's working tree on a conflict (the publish
    // runs in object space, so MAIN is never dirtied with conflict state) — the
    // re-author starts from the still-visible edit instead of a wiped tree.
    assert.equal(readFileSync(join(s.dir, 'doc.md'), 'utf8'), 'L1\nOURS\nL3\n');
    assert.ok(!s.g('status', '--porcelain').includes('U'), 'no unmerged entries dangling in $MAIN');
    // nothing of ours pushed — origin keeps only the sibling edit
    s.g('fetch', '-q', 'origin', 'master');
    assert.equal(showOrigin(s.dir, 'doc.md'), 'L1\nSIBLING\nL3\n');
  } finally {
    s.cleanup();
  }
});

// --- no-op: a sibling already landed our exact edit ---------------------------
test('coordEdit reports a clean no-op when our exact edit is already on origin', () => {
  const s = makeBareOrigin({ 'doc.md': 'before\n' });
  try {
    const sib = cloneOf(s.origin);
    writeFileSync(join(sib, 'doc.md'), 'after\n'); // sibling lands the SAME edit we will make
    execFileSync('git', ['-C', sib, 'commit', '-aqm', 'sibling lands after']);
    execFileSync('git', ['-C', sib, 'push', '-q', 'origin', 'master']);

    writeFileSync(join(s.dir, 'doc.md'), 'after\n'); // our identical hand edit
    const res = coordEdit(s.dir, { relPaths: ['doc.md'], message: 'docs: edit doc' });
    assert.equal(res.noop, true, 'already-present edit is a clean no-op');
    assert.equal(s.g('status', '--porcelain').trim(), '', 'tree clean after no-op');
  } finally {
    s.cleanup();
  }
});

// --- foreign dirt outside the pathspec no longer refuses (plan 1286) -----------
// The publish never reads the working tree outside the pathspec, so a sibling's uncommitted edit on $MAIN
// can't be swept OR fought — the op proceeds, and the foreign dirt survives byte-identical.
// (Pre-1286 this was a loud assertCleanOutsidePathspec refusal; the isolation makes the
// refusal class obsolete for every routed writer.)
test('coordEdit lands despite a dirty tracked file OUTSIDE the pathspec; the foreign dirt survives', () => {
  const s = makeBareOrigin({ 'doc.md': 'd\n', 'other.md': 'o\n' });
  try {
    writeFileSync(join(s.dir, 'doc.md'), 'd-EDITED\n'); // our intended edit
    writeFileSync(join(s.dir, 'other.md'), 'o-FOREIGN\n'); // an uncommitted edit outside relPaths
    const res = coordEdit(s.dir, { relPaths: ['doc.md'], message: 'docs: edit doc' });
    assert.ok(!res.noop, 'the edit landed');
    s.g('fetch', '-q', 'origin', 'master');
    assert.equal(showOrigin(s.dir, 'doc.md'), 'd-EDITED\n', 'our edit is on origin');
    assert.equal(showOrigin(s.dir, 'other.md'), 'o\n', 'the foreign edit was NOT swept');
    assert.equal(
      readFileSync(join(s.dir, 'other.md'), 'utf8'),
      'o-FOREIGN\n',
      'the foreign edit survives untouched in the working tree',
    );
  } finally {
    s.cleanup();
  }
});

// --- non-ff retry under REAL concurrency: two writers, two files, both land ----
// coord-edit is synchronous, so a genuine non-ff (origin moves between our freshen and
// our push) needs two OS processes. Each edits its OWN tracked file, so the loser
// freshens onto the winner's commit, replays its own (still-clean) patch, and lands.
// Real-concurrency no-lost-write smoke (the deterministic non-ff RETRY path is covered by
// the _git push-seam test below). Two OS processes (coord-edit is synchronous), separate
// clones + files; whoever loses the push race rebases silently and both edits survive.
test('coordEdit: two concurrent writers both land (no lost write under real concurrency)', async () => {
  const s = makeBareOrigin({ 'a.md': 'a-base\n', 'b.md': 'b-base\n' });
  try {
    const A = s.dir; // writer A
    const B = cloneOf(s.origin, 'B'); // writer B
    const root = s.root;
    const modUrl = new URL('./coord-edit.mjs', import.meta.url).href;
    const fixture = join(root, 'edit-writer.mjs');
    writeFileSync(
      fixture,
      [
        "import { writeFileSync } from 'node:fs';",
        "import { join } from 'node:path';",
        'const { coordEdit } = await import(process.env.CE_MOD);',
        'const dir = process.env.CE_DIR, file = process.env.CE_FILE, val = process.env.CE_VAL;',
        'writeFileSync(join(dir, file), val + "\\n");',
        "coordEdit(dir, { relPaths: [file], message: 'edit ' + file, attempts: 30 });",
        '',
      ].join('\n'),
    );
    const run = (dir, file, val) =>
      new Promise((res) => {
        const cp = spawn(process.execPath, [fixture], {
          env: { ...process.env, CE_MOD: modUrl, CE_DIR: dir, CE_FILE: file, CE_VAL: val },
        });
        let err = '';
        // Hard timeout: this test runs in the shared pre-push gate; a hung child (deadlock /
        // runaway retry) must FAIL the test fast, never wedge every session's push.
        const timer = setTimeout(() => {
          err += '\n[test] child exceeded 30s — killed';
          cp.kill('SIGKILL');
        }, 30000);
        cp.stderr.on('data', (d) => (err += d));
        cp.on('close', (code) => {
          clearTimeout(timer);
          res({ code, err });
        });
      });
    const [ra, rb] = await Promise.all([run(A, 'a.md', 'a-EDITED'), run(B, 'b.md', 'b-EDITED')]);
    assert.equal(ra.code, 0, `writer A failed: ${ra.err}`);
    assert.equal(rb.code, 0, `writer B failed: ${rb.err}`);
    s.g('fetch', '-q', 'origin', 'master');
    assert.equal(showOrigin(s.dir, 'a.md'), 'a-EDITED\n', "writer A's edit landed");
    assert.equal(showOrigin(s.dir, 'b.md'), 'b-EDITED\n', "writer B's edit landed");
  } finally {
    s.cleanup();
  }
});

// --- DETERMINISTIC lease-rejection retry via the _git push seam ---------------
// Forces exactly one rejected push: a sibling lands an unrelated commit AFTER our fetch but
// BEFORE our push (the seam fires right before the first `git push`), so attempt 1's lease is
// refused; attempt 2 re-fetches, rebuilds on the sibling's tip, and lands. Unlike the
// two-process race above, this ALWAYS exercises the publish's rebuild-on-reject branch.
test('coordEdit retries deterministically on a rejected push and lands (_git push seam)', () => {
  const s = makeBareOrigin({ 'doc.md': 'base-doc\n' });
  try {
    const sib = cloneOf(s.origin);
    writeFileSync(join(s.dir, 'doc.md'), 'EDITED-doc\n');
    let pushes = 0;
    const res = coordEdit(s.dir, {
      relPaths: ['doc.md'],
      message: 'docs: edit doc',
      _git: (d, a, o) => {
        if (a[0] === 'push' && pushes++ === 0) {
          writeFileSync(join(sib, 'sibling.txt'), 'theirs\n');
          execFileSync('git', ['-C', sib, 'add', 'sibling.txt']);
          execFileSync('git', ['-C', sib, 'commit', '-qm', 'sibling']);
          execFileSync('git', ['-C', sib, 'push', '-q', 'origin', 'master']);
        }
        return rawGit(d, a, o);
      },
    });
    assert.ok(res.attempts >= 2, `expected a retry (attempts>=2), got ${res.attempts}`);
    assert.ok(pushes >= 2, 'push attempted again after the non-ff');
    s.g('fetch', '-q', 'origin', 'master');
    assert.equal(showOrigin(s.dir, 'doc.md'), 'EDITED-doc\n', 'our edit landed after the retry');
    assert.equal(showOrigin(s.dir, 'sibling.txt'), 'theirs\n', "the sibling's commit survived");
  } finally {
    s.cleanup();
  }
});

// --- untracked path rejection (new files unsupported) -------------------------
test('coordEdit rejects an untracked path in --paths (git diff HEAD would silently drop it)', () => {
  const s = makeBareOrigin({ 'doc.md': 'd\n' });
  try {
    writeFileSync(join(s.dir, 'doc.md'), 'd-EDITED\n');
    writeFileSync(join(s.dir, 'newfile.md'), 'brand new\n'); // untracked
    assert.throws(
      () => coordEdit(s.dir, { relPaths: ['doc.md', 'newfile.md'], message: 'm' }),
      /not tracked/,
    );
    // nothing pushed — newfile.md must not have been swept in behind a misleading success
    s.g('fetch', '-q', 'origin', 'master');
    assert.equal(s.g('show', 'origin/master:doc.md'), 'd\n', 'doc.md unchanged on origin');
  } finally {
    s.cleanup();
  }
});

// --- plan 1684: docs/superpowers/batches/** new-file carve-out ----------------

test('coordEdit lands a brand-new docs/superpowers/batches/**/batch.md (carve-out)', () => {
  const s = makeBareOrigin();
  try {
    const rel = 'docs/superpowers/batches/batch-x/batch.md';
    mkdirSync(join(s.dir, 'docs', 'superpowers', 'batches', 'batch-x'), { recursive: true });
    writeFileSync(join(s.dir, rel), '# batch-x\n');
    const res = coordEdit(s.dir, { relPaths: [rel], message: 'chore(batch): mint batch-x' });
    assert.ok(!res.noop);
    assert.deepEqual(res.changed, [rel]);
    s.g('fetch', '-q', 'origin', 'master');
    assert.equal(showOrigin(s.dir, rel), '# batch-x\n', 'new batch folder file landed on origin');
    assert.equal(s.g('status', '--porcelain').trim(), '', 'working tree clean after land');
  } finally {
    s.cleanup();
  }
});

// Regression test (plan 1678 batch review finding [1]): a carve-out path has no HEAD blob under
// MAIN's OLD local HEAD, so the post-land cleanup DELETES its working-tree copy before attempting
// to recreate it via ff (git merge --ff-only refuses when a matching untracked file already
// occupies the target path — confirmed empirically, not merely inferred). When MAIN itself has
// genuinely diverged (its own unpushed local commit, unrelated to the carve-out path), that ff
// fails for real — the carve-out file must be recovered from the already-landed patch rather than
// left silently missing even though coordEdit() reports success.
test('coordEdit recovers a carve-out file on disk when the post-land ff fails (diverged MAIN)', () => {
  const s = makeBareOrigin();
  try {
    // MAIN gets an unpushed local commit, unrelated to the carve-out path.
    writeFileSync(join(s.dir, 'local-only.txt'), 'mainDir has an unpushed commit\n');
    s.g('add', 'local-only.txt');
    s.g('commit', '-qm', 'local-only, never pushed');

    // Origin advances past MAIN's old tip via a sibling, so MAIN's eventual `merge --ff-only`
    // sees BOTH a local-only commit AND missed upstream commits — genuine, unresolvable divergence.
    const sib = cloneOf(s.origin);
    writeFileSync(join(sib, 'sibling.txt'), 'theirs\n');
    execFileSync('git', ['-C', sib, 'add', 'sibling.txt']);
    execFileSync('git', ['-C', sib, 'commit', '-qm', 'sibling']);
    execFileSync('git', ['-C', sib, 'push', '-q', 'origin', 'master']);

    const rel = 'docs/superpowers/batches/batch-y/batch.md';
    mkdirSync(join(s.dir, 'docs', 'superpowers', 'batches', 'batch-y'), { recursive: true });
    writeFileSync(join(s.dir, rel), '# batch-y\n');
    const res = coordEdit(s.dir, { relPaths: [rel], message: 'chore(batch): mint batch-y' });
    assert.ok(!res.noop);
    assert.deepEqual(res.changed, [rel]);

    // The land succeeds on origin regardless of MAIN's own divergence — the publish builds on
    // origin's tip in object space, never on mainDir's own branch.
    s.g('fetch', '-q', 'origin', 'master');
    assert.equal(showOrigin(s.dir, rel), '# batch-y\n', 'the batch file landed on origin');

    // MAIN's own post-land ff genuinely failed (real divergence, not a transient hiccup) — the
    // carve-out file must not be silently missing from disk even though coordEdit() reported
    // success.
    assert.equal(
      readFileSync(join(s.dir, rel), 'utf8'),
      '# batch-y\n',
      'carve-out file recovered on disk despite the failed ff',
    );
  } finally {
    s.cleanup();
  }
});

// Regression test (plan 1678 batch review finding [0], second round): the ff-failure recovery
// path must re-materialize ONLY the carve-out path, never the full captured patch — reapplying
// the full patch would re-dirty an OTHER, already-landed tracked file in the SAME call as local
// (unpushed) modifications, which a subsequent `merge --ff-only` would then hard-refuse on
// ("local changes would be overwritten"), wedging MAIN's ff entirely instead of merely lagging.
test('coordEdit ff-failure recovery does not re-dirty an ordinary tracked path landed in the same call', () => {
  const s = makeBareOrigin({ 'doc.md': 'd-base\n' });
  try {
    writeFileSync(join(s.dir, 'local-only.txt'), 'mainDir has an unpushed commit\n');
    s.g('add', 'local-only.txt');
    s.g('commit', '-qm', 'local-only, never pushed');

    const sib = cloneOf(s.origin);
    writeFileSync(join(sib, 'sibling.txt'), 'theirs\n');
    execFileSync('git', ['-C', sib, 'add', 'sibling.txt']);
    execFileSync('git', ['-C', sib, 'commit', '-qm', 'sibling']);
    execFileSync('git', ['-C', sib, 'push', '-q', 'origin', 'master']);

    const rel = 'docs/superpowers/batches/batch-z/batch.md';
    mkdirSync(join(s.dir, 'docs', 'superpowers', 'batches', 'batch-z'), { recursive: true });
    writeFileSync(join(s.dir, rel), '# batch-z\n');
    writeFileSync(join(s.dir, 'doc.md'), 'd-EDITED\n');
    const res = coordEdit(s.dir, {
      relPaths: [rel, 'doc.md'],
      message: 'chore(batch): mint batch-z + edit doc',
    });
    assert.ok(!res.noop);
    assert.deepEqual(res.changed.sort(), [rel, 'doc.md'].sort());

    s.g('fetch', '-q', 'origin', 'master');
    assert.equal(showOrigin(s.dir, rel), '# batch-z\n', 'the batch file landed on origin');
    assert.equal(showOrigin(s.dir, 'doc.md'), 'd-EDITED\n', 'the doc.md edit landed on origin');

    // Carve-out file recovered on disk despite the failed ff.
    assert.equal(readFileSync(join(s.dir, rel), 'utf8'), '# batch-z\n');
    // doc.md must NOT be re-dirtied as a phantom local modification — the post-land restore already
    // reverted it to (old) HEAD cleanly before the ff attempt, and the recovery step must not
    // touch it at all.
    const status = s.g('status', '--porcelain', '--', 'doc.md').trim();
    assert.equal(status, '', `doc.md must be clean after the ff-failure recovery, got: ${status}`);
  } finally {
    s.cleanup();
  }
});

test('coordEdit still refuses a brand-new file OUTSIDE docs/superpowers/batches/ (no carve-out)', () => {
  const s = makeBareOrigin();
  try {
    writeFileSync(join(s.dir, 'newplan.md'), 'brand new\n');
    assert.throws(
      () => coordEdit(s.dir, { relPaths: ['newplan.md'], message: 'm' }),
      /not tracked/,
    );
    s.g('fetch', '-q', 'origin', 'master');
    assert.throws(() => showOrigin(s.dir, 'newplan.md'), 'must not have landed on origin');
  } finally {
    s.cleanup();
  }
});

test('coordEdit refuses a MIX of a new batches/** file and a new file elsewhere (all-or-nothing)', () => {
  const s = makeBareOrigin();
  try {
    const batchRel = 'docs/superpowers/batches/batch-y/batch.md';
    mkdirSync(join(s.dir, 'docs', 'superpowers', 'batches', 'batch-y'), { recursive: true });
    writeFileSync(join(s.dir, batchRel), '# batch-y\n');
    writeFileSync(join(s.dir, 'newplan.md'), 'brand new\n');
    assert.throws(
      () => coordEdit(s.dir, { relPaths: [batchRel, 'newplan.md'], message: 'm' }),
      /not tracked/,
    );
    // the carve-out must not have left a stray intent-to-add marker on the batches file
    assert.equal(
      s.g('status', '--porcelain', '--', batchRel).trim().slice(0, 2),
      '??',
      'batches file reverts to plain untracked after the mixed refusal',
    );
    s.g('fetch', '-q', 'origin', 'master');
    assert.throws(() => showOrigin(s.dir, batchRel), 'must not have landed on origin');
  } finally {
    s.cleanup();
  }
});

test('coordEdit carve-out composes with an ordinary tracked-file edit in the same call', () => {
  const s = makeBareOrigin({ 'doc.md': 'line1\n' });
  try {
    const batchRel = 'docs/superpowers/batches/batch-z/batch.md';
    mkdirSync(join(s.dir, 'docs', 'superpowers', 'batches', 'batch-z'), { recursive: true });
    writeFileSync(join(s.dir, batchRel), '# batch-z\n');
    writeFileSync(join(s.dir, 'doc.md'), 'line1\nEDITED\n');
    const res = coordEdit(s.dir, {
      relPaths: ['doc.md', batchRel],
      message: 'docs: edit + mint batch-z',
    });
    assert.ok(!res.noop);
    s.g('fetch', '-q', 'origin', 'master');
    assert.equal(showOrigin(s.dir, batchRel), '# batch-z\n');
    assert.equal(showOrigin(s.dir, 'doc.md'), 'line1\nEDITED\n');
  } finally {
    s.cleanup();
  }
});

// --- changed-reporting: only files that actually had an edit are reported ------
test('coordEdit.changed lists only the paths that actually changed (not every --paths name)', () => {
  const s = makeBareOrigin({ 'a.md': 'a\n', 'b.md': 'b\n' });
  try {
    writeFileSync(join(s.dir, 'a.md'), 'a-EDITED\n'); // only a.md changes; b.md untouched
    const res = coordEdit(s.dir, { relPaths: ['a.md', 'b.md'], message: 'docs: edit a' });
    assert.deepEqual(res.changed, ['a.md'], 'only a.md reported as changed');
    s.g('fetch', '-q', 'origin', 'master');
    assert.equal(showOrigin(s.dir, 'a.md'), 'a-EDITED\n');
    assert.equal(showOrigin(s.dir, 'b.md'), 'b\n', 'b.md untouched on origin');
  } finally {
    s.cleanup();
  }
});

test('coordEdit requires a non-empty message', () => {
  const s = makeBareOrigin({ 'doc.md': 'a\n' });
  try {
    writeFileSync(join(s.dir, 'doc.md'), 'b\n');
    assert.throws(
      () => coordEdit(s.dir, { relPaths: ['doc.md'], message: '' }),
      /non-empty message/,
    );
    assert.throws(() => coordEdit(s.dir, { relPaths: ['doc.md'] }), /non-empty message/);
  } finally {
    s.cleanup();
  }
});

// ── plan 5400 Phase 2: content in ────────────────────────────────────────────────────────────
// coord-edit reads the edited bytes + $MAIN's HEAD and publishes them with publishToMaster; no
// coord checkout, no local commit, no rollback. These pin the parts of that contract the older
// tests above do not reach.

test('captureEdit returns the base commit and only the files that differ from HEAD', () => {
  const s = makeBareOrigin({ 'a.md': 'a\n', 'b.md': 'b\n' });
  try {
    writeFileSync(join(s.dir, 'a.md'), 'a-EDITED\n');
    const edit = captureEdit(s.dir, ['a.md', 'b.md']);
    assert.equal(edit.base, s.g('rev-parse', 'HEAD').trim(), 'base is $MAIN HEAD');
    assert.deepEqual(edit.changed, ['a.md']);
    assert.equal(String(edit.changes['a.md']), 'a-EDITED\n');
    assert.ok(!('b.md' in edit.changes), 'an unchanged file is not published');
  } finally {
    s.cleanup();
  }
});

test('coordEdit publishes a CRLF working copy as the LF blob git add would make', () => {
  const s = makeBareOrigin({ 'doc.md': 'a\nb\n' });
  try {
    s.g('config', 'core.autocrlf', 'true');
    // a CRLF copy of the unchanged content is no edit at all
    writeFileSync(join(s.dir, 'doc.md'), 'a\r\nb\r\n');
    assert.throws(
      () => coordEdit(s.dir, { relPaths: ['doc.md'], message: 'm' }),
      (e) => e.code === 'NO_CHANGES',
    );
    writeFileSync(join(s.dir, 'doc.md'), 'a\r\nB\r\n');
    coordEdit(s.dir, { relPaths: ['doc.md'], message: 'docs: crlf edit' });
    s.g('fetch', '-q', 'origin', 'master');
    assert.equal(showOrigin(s.dir, 'doc.md'), 'a\nB\n', 'origin carries the LF blob');
  } finally {
    s.cleanup();
  }
});

test('coordEdit lands a deleted tracked file as a delete', () => {
  const s = makeBareOrigin({ 'doc.md': 'd\n', 'keep.md': 'k\n' });
  try {
    rmSync(join(s.dir, 'doc.md'));
    const res = coordEdit(s.dir, { relPaths: ['doc.md'], message: 'docs: drop doc' });
    assert.deepEqual(res.changed, ['doc.md']);
    s.g('fetch', '-q', 'origin', 'master');
    assert.throws(() => showOrigin(s.dir, 'doc.md'), 'doc.md is gone on origin');
    assert.equal(showOrigin(s.dir, 'keep.md'), 'k\n');
    assert.equal(s.g('status', '--porcelain').trim(), '', 'working tree clean after land');
  } finally {
    s.cleanup();
  }
});

test('coordEdit lands a whole new carve-out directory named as one pathspec', () => {
  const s = makeBareOrigin();
  try {
    const dir = 'docs/superpowers/batches/batch-d';
    mkdirSync(join(s.dir, dir), { recursive: true });
    writeFileSync(join(s.dir, dir, 'batch.md'), '# batch-d\n');
    writeFileSync(join(s.dir, dir, 'notes.md'), 'n\n');
    const res = coordEdit(s.dir, { relPaths: [dir], message: 'chore(batch): mint batch-d' });
    assert.deepEqual(res.changed.sort(), [`${dir}/batch.md`, `${dir}/notes.md`]);
    s.g('fetch', '-q', 'origin', 'master');
    assert.equal(showOrigin(s.dir, `${dir}/batch.md`), '# batch-d\n');
    assert.equal(showOrigin(s.dir, `${dir}/notes.md`), 'n\n');
  } finally {
    s.cleanup();
  }
});

test('coordEdit publishes only the working-tree delta, not $MAIN unpushed commits', () => {
  const s = makeBareOrigin({ 'doc.md': 'L1\nL2\nL3\nL4\nL5\n', 'other.md': 'o\n' });
  try {
    // an unpushed local commit touching another file and doc.md's first line
    writeFileSync(join(s.dir, 'other.md'), 'o-LOCAL\n');
    writeFileSync(join(s.dir, 'doc.md'), 'LOCAL1\nL2\nL3\nL4\nL5\n');
    s.g('commit', '-qam', 'local, never pushed');
    writeFileSync(join(s.dir, 'doc.md'), 'LOCAL1\nL2\nL3\nL4\nW5\n'); // the hand edit: L5
    coordEdit(s.dir, { relPaths: ['doc.md'], message: 'docs: edit L5' });
    s.g('fetch', '-q', 'origin', 'master');
    assert.equal(showOrigin(s.dir, 'doc.md'), 'L1\nL2\nL3\nL4\nW5\n', 'only the L5 edit landed');
    assert.equal(showOrigin(s.dir, 'other.md'), 'o\n', 'the unpushed commit stayed local');
  } finally {
    s.cleanup();
  }
});

// --- CLI front door: argv → stdout / exit code ----------------------------------
// plan 5730: a hand edit of a plan file may not change a lifecycle stamp; prose still lands.
test('coordEdit refuses a plan edit that changes a lifecycle stamp, naming its owning tool', () => {
  const s = makeBareOrigin();
  try {
    const rel = 'docs/superpowers/plans/ready/0601-Coord-x.md';
    const plan = (stage, body) => `---\nsummary: x\nstage: ${stage}\n---\n\n# 0601\n\n${body}\n`;
    mkdirSync(join(s.dir, dirname(rel)), { recursive: true });
    writeFileSync(join(s.dir, rel), plan('stub', 'old'));
    s.g('add', '-A');
    s.g('commit', '-qm', 'plan');
    s.g('push', '-q', 'origin', 'master');
    const tip = s.g('rev-parse', 'origin/master').trim();
    writeFileSync(join(s.dir, rel), plan('specced', 'new'));
    assert.throws(
      () => coordEdit(s.dir, { relPaths: [rel], message: 'docs: stamp by hand' }),
      (e) => {
        assert.equal(e.code, 'LIFECYCLE_FIELD');
        assert.match(
          e.message,
          /^coord-edit: refusing to change lifecycle field stage \(stub → specced\) — it is owned by node scripts\/stamp-exec-model\.mjs; use that tool\.$/,
        );
        return true;
      },
    );
    s.g('fetch', '-q', 'origin', 'master');
    assert.equal(s.g('rev-parse', 'origin/master').trim(), tip, 'nothing pushed');
    writeFileSync(join(s.dir, rel), plan('stub', 'new'));
    coordEdit(s.dir, { relPaths: [rel], message: 'docs: prose only' });
    s.g('fetch', '-q', 'origin', 'master');
    assert.equal(showOrigin(s.dir, rel), plan('stub', 'new'), 'a prose-only edit still lands');
  } finally {
    s.cleanup();
  }
});

const cliPath = fileURLToPath(new URL('./coord-edit.mjs', import.meta.url));
function runCli(dir, args) {
  try {
    const stdout = execFileSync(process.execPath, [cliPath, ...args], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, COORD_MAIN_DIR: dir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { code: 0, stdout, stderr: '' };
  } catch (e) {
    return { code: e.status, stdout: e.stdout || '', stderr: e.stderr || '' };
  }
}

test('coord-edit CLI lands an edit and prints the committed line (exit 0)', () => {
  const s = makeBareOrigin({ 'doc.md': 'a\n', 'b.md': 'b\n' });
  try {
    writeFileSync(join(s.dir, 'doc.md'), 'A\n');
    const r = runCli(s.dir, ['--paths', 'doc.md', 'b.md', '--message', 'docs: cli edit']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /coord-edit: \[doc\.md\] — committed \+ pushed to master\./);
    s.g('fetch', '-q', 'origin', 'master');
    assert.equal(showOrigin(s.dir, 'doc.md'), 'A\n');
    assert.match(s.g('log', '-1', '--format=%B', 'origin/master'), /^docs: cli edit/);
  } finally {
    s.cleanup();
  }
});

test('coord-edit CLI --dry lists the changed files and pushes nothing (exit 0)', () => {
  const s = makeBareOrigin({ 'doc.md': 'a\n', 'b.md': 'b\n' });
  try {
    writeFileSync(join(s.dir, 'doc.md'), 'A\n');
    const r = runCli(s.dir, ['--paths', 'doc.md', 'b.md', '--message', 'm', '--dry']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /\[dry\] would land edits to:\n {2}doc\.md\n {2}commit "m"/);
    s.g('fetch', '-q', 'origin', 'master');
    assert.equal(showOrigin(s.dir, 'doc.md'), 'a\n', 'nothing pushed');
  } finally {
    s.cleanup();
  }
});

test('coord-edit CLI exits 2 when there is no edit, 3 on a same-line conflict', () => {
  const s = makeBareOrigin({ 'doc.md': 'L1\nL2\nL3\n' });
  try {
    const none = runCli(s.dir, ['--paths', 'doc.md', '--message', 'm']);
    assert.equal(none.code, 2);
    assert.match(none.stderr, /no uncommitted changes in \[doc\.md\]/);

    const sib = cloneOf(s.origin);
    writeFileSync(join(sib, 'doc.md'), 'L1\nSIBLING\nL3\n');
    execFileSync('git', ['-C', sib, 'commit', '-aqm', 'sibling edits L2']);
    execFileSync('git', ['-C', sib, 'push', '-q', 'origin', 'master']);
    writeFileSync(join(s.dir, 'doc.md'), 'L1\nOURS\nL3\n');
    const clash = runCli(s.dir, ['--paths', 'doc.md', '--message', 'm']);
    assert.equal(clash.code, 3);
    assert.match(clash.stderr, /the captured edit no longer applies to \[doc\.md\]/);
    assert.equal(readFileSync(join(s.dir, 'doc.md'), 'utf8'), 'L1\nOURS\nL3\n', 'edit kept');
  } finally {
    s.cleanup();
  }
});

// --- plan 7369: the push table's publish checks run before the land -----------------------
const CHECK_SEED = {
  'check-stub.mjs': [
    "import { readFileSync } from 'node:fs';",
    "const files = readFileSync(0, 'utf8').split('\\n').filter(Boolean);",
    "const bad = files.filter((f) => readFileSync(f, 'utf8').includes('FORBIDDEN-WORD'));",
    "for (const f of bad) console.log('stub: FINDING ' + f);",
    'process.exit(bad.length ? 3 : 0);',
    '',
  ].join('\n'),
  'coord.config.json': JSON.stringify({
    prePush: {
      steps: [
        {
          name: 'word-check',
          mode: 'block',
          argv: ['node', 'check-stub.mjs'],
          publishArgv: ['node', 'check-stub.mjs'],
          refs: 'any',
          args: 'changed-stdin',
          changed: '\\.md$',
          refuseOn: [3],
          owner: 'core',
        },
      ],
    },
  }),
  'doc.md': 'clean\n',
};

test('7369: coordEdit throws PUBLISH_CHECK on a doc holding the word and pushes nothing', () => {
  const s = makeBareOrigin(CHECK_SEED);
  try {
    const tip = s.g('rev-parse', 'origin/master').trim();
    writeFileSync(join(s.dir, 'doc.md'), 'a FORBIDDEN-WORD here\n');
    const lines = [];
    assert.throws(
      () =>
        coordEdit(s.dir, {
          relPaths: ['doc.md'],
          message: 'docs: edit doc',
          log: (l) => lines.push(l),
        }),
      (e) =>
        e.code === 'PUBLISH_CHECK' &&
        /^coord-edit: NOT landed: the word-check check refused \[doc\.md\]\./.test(e.message),
    );
    assert.ok(lines.includes('stub: FINDING doc.md'), lines.join('|'));
    assert.equal(
      execFileSync('git', ['-C', s.origin, 'rev-parse', 'master'], { encoding: 'utf8' }).trim(),
      tip,
    );
    assert.equal(
      readFileSync(join(s.dir, 'doc.md'), 'utf8'),
      'a FORBIDDEN-WORD here\n',
      'edit kept',
    );
  } finally {
    s.cleanup();
  }
});

test('7369: coordEdit lands the same doc without the word', () => {
  const s = makeBareOrigin(CHECK_SEED);
  try {
    writeFileSync(join(s.dir, 'doc.md'), 'edited clean\n');
    const res = coordEdit(s.dir, {
      relPaths: ['doc.md'],
      message: 'docs: edit doc',
      log: () => {},
    });
    assert.ok(!res.noop);
    s.g('fetch', '-q', 'origin', 'master');
    assert.equal(showOrigin(s.dir, 'doc.md'), 'edited clean\n');
  } finally {
    s.cleanup();
  }
});

test('7369: the CLI exits 1 on a refusal and --dry exits 1 with the would-be-refused line', () => {
  const s = makeBareOrigin(CHECK_SEED);
  try {
    writeFileSync(join(s.dir, 'doc.md'), 'a FORBIDDEN-WORD here\n');
    const real = runCli(s.dir, ['--paths', 'doc.md', '--message', 'm']);
    assert.equal(real.code, 1, real.stderr);
    assert.match(real.stderr, /coord-edit: NOT landed: the word-check check refused \[doc\.md\]/);
    const dry = runCli(s.dir, ['--paths', 'doc.md', '--message', 'm', '--dry']);
    assert.equal(dry.code, 1, dry.stderr);
    assert.match(dry.stderr, /\[dry\] would be refused by word-check/);
  } finally {
    s.cleanup();
  }
});
