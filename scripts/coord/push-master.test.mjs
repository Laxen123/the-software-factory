import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
// scripts/coord/push-master.test.mjs — name-paired test for push-master.mjs (plan 5079 T2).
//
// The fixture is a real repo with a bare origin and a pre-push hook that stands in for the
// gate: it counts its own runs into a file and, on its FIRST run, pushes a sibling commit to
// origin straight after "passing" — the plan-4986 shape (a gate that outlasts master's commit
// rate loses the race after it passed). Like husky's wrapper, the hook does nothing under
// HUSKY=0, which is how publishToMaster pushes, so the run count says how many times the
// gate ran.

import { test } from 'node:test';
import { EPIC_FOLDER } from './epic-file.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  chmodSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';
import { fileURLToPath } from 'node:url';
import { publishToMaster, treeReaderAt } from './coord-git.mjs';
import { regenerateIndexContent } from './build-index.mjs';
import { renderSpecsBlock } from './build-index-lib.mjs';
import { ioFromReader, overlayIo } from './tree-io.mjs';
import { healMasterSync } from './heal-main.mjs';
import {
  parsePushMasterArgs,
  publishPaths,
  pushMaster,
  settleMainAfterPublish,
} from './push-master.mjs';

const mkdtempSync = trackedMkdtempSync();

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, HUSKY: '' } });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'push-master-'));
  const bare = join(root, 'origin.git');
  const main = join(root, 'main');
  const sibling = join(root, 'sibling');
  spawnSync('git', ['init', '-q', '--bare', '-b', 'master', bare]);
  spawnSync('git', ['init', '-q', '-b', 'master', main]);
  for (const d of [main]) {
    git(d, 'config', 'user.email', 't@t');
    git(d, 'config', 'user.name', 'push-master-test');
    git(d, 'config', 'commit.gpgsign', 'false');
  }
  writeFileSync(join(main, 'README.md'), 'base\n');
  git(main, 'add', '.');
  git(main, 'commit', '-qm', 'init');
  git(main, 'remote', 'add', 'origin', bare);
  git(main, 'push', '-q', 'origin', 'master');
  spawnSync('git', ['clone', '-q', bare, sibling]);
  git(sibling, 'config', 'user.email', 's@s');
  git(sibling, 'config', 'user.name', 'sibling');
  git(sibling, 'config', 'commit.gpgsign', 'false');

  const hooks = join(root, 'hooks');
  mkdirSync(hooks);
  const counter = join(root, 'gate-runs');
  const hook = join(hooks, 'pre-push');
  writeFileSync(
    hook,
    [
      '#!/bin/sh',
      '[ "$HUSKY" = 0 ] && exit 0',
      `echo run >> "${counter}"`,
      `if [ "$(wc -l < "${counter}")" -eq 1 ] && [ -n "$RACE" ]; then`,
      `  ( cd "${sibling}" && unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE && echo race >> docs-handoff.md && git add docs-handoff.md && git commit -qm sibling && git push -q origin master ) >/dev/null 2>&1`,
      'fi',
      '[ -z "$GATE_FAIL" ] || { echo "gate: red" >&2; exit 1; }',
      'exit 0',
      '',
    ].join('\n'),
  );
  chmodSync(hook, 0o755);
  git(main, 'config', 'core.hooksPath', hooks);
  const runs = () =>
    existsSync(counter) ? readFileSync(counter, 'utf8').trim().split('\n').length : 0;
  return { root, main, bare, sibling, runs };
}

function commitDocs(main, n) {
  mkdirSync(join(main, 'docs', 'runbooks'), { recursive: true });
  for (let i = 0; i < n; i++) {
    writeFileSync(
      join(main, i % 2 ? 'CLAUDE.md' : join('docs', 'runbooks', `r${i}.md`)),
      `doc ${i}\n`,
    );
    git(main, 'add', '.');
    git(main, 'commit', '-qm', `docs ${i}`);
  }
}

const quiet = { log: () => {} };

test('retired stack mode requires explicit paths', () => {
  assert.equal(pushMaster({ log: () => {} }).outcome, 'refused-usage');
});

// ── plan 5400 Phase 2: the path-taking publish (`push-master <paths…> -m <msg>`) ──────────────

const RB = 'docs/runbooks/rb.md';

// A committed + pushed doc on MAIN, and a helper that lands a sibling edit on origin.
function pathFixture(content = 'one\ntwo\nthree\nfour\nfive\n') {
  const f = fixture();
  mkdirSync(join(f.main, 'docs', 'runbooks'), { recursive: true });
  writeFileSync(join(f.main, RB), content);
  git(f.main, 'add', '.');
  git(f.main, 'commit', '-qm', 'seed rb');
  git(f.main, 'push', '-q', 'origin', 'master');
  git(f.sibling, 'pull', '-q', 'origin', 'master');
  const siblingEdit = (rel, text) => {
    writeFileSync(join(f.sibling, rel), text);
    git(f.sibling, 'add', '.');
    git(f.sibling, 'commit', '-qm', `sibling ${rel}`);
    git(f.sibling, 'push', '-q', 'origin', 'master');
  };
  return { ...f, siblingEdit };
}

test('publishPaths publishes an edited doc from disk, commits nothing locally, and converges published paths', () => {
  const f = pathFixture();
  const head = git(f.main, 'rev-parse', 'HEAD');
  const gateRuns = f.runs(); // the fixture's own seed push ran the gate
  writeFileSync(join(f.main, RB), 'one\ntwo\nTHREE\nfour\nfive\n');
  const r = publishPaths({ mainDir: f.main, paths: [RB], message: 'docs: rb', ...quiet });
  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(r.outcome, 'published');
  assert.equal(git(f.bare, 'rev-parse', 'master'), r.sha);
  assert.equal(git(f.bare, 'show', `master:${RB}`), 'one\ntwo\nTHREE\nfour\nfive');
  assert.equal(git(f.bare, 'show', '-s', '--format=%P', 'master'), head, 'parent = old tip');
  assert.match(git(f.bare, 'log', '-1', '--format=%B', 'master'), /^docs: rb/);
  assert.equal(r.settled, true);
  assert.equal(git(f.main, 'rev-parse', 'HEAD'), r.sha, 'MAIN converged at the published tip');
  assert.equal(git(f.main, 'status', '--porcelain'), '', 'published paths converged');
  assert.equal(f.runs(), gateRuns, 'the publish never runs the pre-push gate');
});

test('publishPaths 3-way merges an edit on another line of the same file that origin took meanwhile', () => {
  const f = pathFixture();
  // Different-sized edits stay visible even with core.checkStat=minimal and
  // core.trustctime=false: same-size writes within one second can look clean.
  f.siblingEdit(RB, 'SIBLING-ONE\ntwo\nthree\nfour\nfive\n');
  writeFileSync(join(f.main, RB), 'one\ntwo\nthree\nfour\nCALLER-FIVE\n');
  const lines = [];
  const r = publishPaths({
    mainDir: f.main,
    paths: [RB],
    message: 'docs: rb five',
    log: (m) => lines.push(m),
  });
  assert.equal(r.outcome, 'published', JSON.stringify(r));
  assert.equal(git(f.bare, 'show', `master:${RB}`), 'SIBLING-ONE\ntwo\nthree\nfour\nCALLER-FIVE');
  // plan 5781 flips this on purpose: the merged bytes are written back, so MAIN catches up.
  assert.equal(r.settled, true, 'the merged result is written back and MAIN settles');
  assert.deepEqual(r.wroteBack, [RB]);
  assert.match(lines.join('\n'), /MAIN fast-forwarded/);
  assert.equal(
    readFileSync(join(f.main, RB), 'utf8'),
    'SIBLING-ONE\ntwo\nthree\nfour\nCALLER-FIVE\n',
  );
  assert.equal(git(f.main, 'rev-parse', 'HEAD'), r.sha);
  assert.equal(git(f.main, 'status', '--porcelain'), '');
});

test('publishPaths refuses a conflicting edit and pushes nothing', () => {
  const f = pathFixture();
  f.siblingEdit(RB, 'one\ntwo\nSIBLING\nfour\nfive\n');
  const originTip = git(f.bare, 'rev-parse', 'master');
  writeFileSync(join(f.main, RB), 'one\ntwo\nMINE\nfour\nfive\n');
  const r = publishPaths({ mainDir: f.main, paths: [RB], message: 'docs: rb', ...quiet });
  assert.equal(r.code, 1);
  assert.equal(r.outcome, 'conflict');
  assert.deepEqual(r.paths, [RB]);
  assert.equal(git(f.bare, 'rev-parse', 'master'), originTip, 'origin untouched');
  assert.equal(readFileSync(join(f.main, RB), 'utf8'), 'one\ntwo\nMINE\nfour\nfive\n');
});

test('publishPaths publishes a new untracked doc and a deleted tracked doc', () => {
  const f = pathFixture();
  writeFileSync(join(f.main, 'docs', 'runbooks', 'new.md'), 'fresh\n');
  rmSync(join(f.main, RB));
  const r = publishPaths({
    mainDir: f.main,
    paths: ['docs/runbooks/new.md', RB],
    message: 'docs: add new, drop rb',
    ...quiet,
  });
  assert.equal(r.outcome, 'published', JSON.stringify(r));
  const tree = git(f.bare, 'ls-tree', '-r', '--name-only', 'master');
  assert.match(tree, /docs\/runbooks\/new\.md/);
  assert.doesNotMatch(tree, /docs\/runbooks\/rb\.md/);
  assert.equal(r.settled, true);
  assert.equal(git(f.main, 'status', '--porcelain'), '');
});

function epicPublishFixture() {
  const f = pathFixture();
  const rel = `${EPIC_FOLDER}/some-epic.md`;
  mkdirSync(dirname(join(f.main, rel)), { recursive: true });
  writeFileSync(join(f.main, rel), 'epic body\n');
  writeFileSync(
    join(f.main, 'coord.config.json'),
    JSON.stringify({
      planStore: { authority: 'coord/plans', viewFolders: { ready: '4.ready' } },
    }),
  );
  git(f.main, 'add', '.');
  git(f.main, 'commit', '-qm', 'seed epic and view policy');
  git(f.main, 'push', '-q', 'origin', 'master');
  return { ...f, rel };
}

test('plan 7000: publishPaths publishes an edited epic in the numbered folder', () => {
  const f = epicPublishFixture();
  writeFileSync(join(f.main, f.rel), 'edited epic body\n');
  const r = publishPaths({ mainDir: f.main, paths: [f.rel], message: 'docs: epic', ...quiet });
  assert.equal(r.outcome, 'published', JSON.stringify(r));
  assert.equal(git(f.bare, 'show', `master:${f.rel}`), 'edited epic body');
});

test('plan 7000: publishPaths refuses a numbered plan projection', () => {
  const f = epicPublishFixture();
  const rel = 'docs/superpowers/plans/4.ready/9999-Coord-x.md';
  mkdirSync(join(f.main, rel, '..'), { recursive: true });
  writeFileSync(join(f.main, rel), '# Generated\n');
  const originTip = git(f.bare, 'rev-parse', 'master');
  const logs = [];
  const r = publishPaths({
    mainDir: f.main,
    paths: [rel],
    message: 'docs: view',
    log: (line) => logs.push(line),
  });
  assert.notEqual(r.code, 0);
  assert.match(logs.join('\n'), /plan-store projection/);
  assert.equal(git(f.bare, 'rev-parse', 'master'), originTip);
});

test('plan 7000: publishPaths refuses the old epic folder and names its replacement', () => {
  const f = epicPublishFixture();
  const rel = 'docs/superpowers/epics/some-epic.md';
  mkdirSync(join(f.main, rel, '..'), { recursive: true });
  writeFileSync(join(f.main, rel), 'stray edit\n');
  const originTip = git(f.bare, 'rev-parse', 'master');
  const logs = [];
  const r = publishPaths({
    mainDir: f.main,
    paths: [rel],
    message: 'docs: old epic',
    log: (line) => logs.push(line),
  });
  assert.notEqual(r.code, 0);
  assert.match(logs.join('\n'), new RegExp(`${EPIC_FOLDER.replaceAll('.', '\\.')}/`));
  assert.equal(git(f.bare, 'rev-parse', 'master'), originTip);
});

test('plan 7366: publishPaths refuses the retired numbered epic folder', () => {
  const f = epicPublishFixture();
  const rel = 'docs/superpowers/plans/2.epics/some-epic.md';
  mkdirSync(join(f.main, rel, '..'), { recursive: true });
  writeFileSync(join(f.main, rel), 'stray edit\n');
  const originTip = git(f.bare, 'rev-parse', 'master');
  const logs = [];
  const r = publishPaths({
    mainDir: f.main,
    paths: [rel],
    message: 'docs: old epic',
    log: (line) => logs.push(line),
  });
  assert.notEqual(r.code, 0);
  assert.match(logs.join('\n'), new RegExp(`${EPIC_FOLDER.replaceAll('.', '\\.')}/`));
  assert.equal(git(f.bare, 'rev-parse', 'master'), originTip);
});

test('publishPaths refuses a code path before publishing anything', () => {
  const f = pathFixture();
  mkdirSync(join(f.main, 'scripts', 'coord'), { recursive: true });
  writeFileSync(join(f.main, 'scripts', 'coord', 'x.mjs'), 'export {};\n');
  const originTip = git(f.bare, 'rev-parse', 'master');
  const r = publishPaths({
    mainDir: f.main,
    paths: ['scripts/coord/x.mjs', RB],
    message: 'nope',
    ...quiet,
  });
  assert.equal(r.code, 2);
  assert.equal(r.outcome, 'refused-code');
  assert.deepEqual(r.paths, ['scripts/coord/x.mjs']);
  assert.equal(git(f.bare, 'rev-parse', 'master'), originTip);
});

test('publishPaths refuses a path that also has unpushed local commits', () => {
  const f = pathFixture();
  writeFileSync(join(f.main, RB), 'committed locally\n');
  git(f.main, 'commit', '-qam', 'local rb');
  writeFileSync(join(f.main, RB), 'committed locally\nand more\n');
  const r = publishPaths({ mainDir: f.main, paths: [RB], message: 'docs: rb', ...quiet });
  assert.equal(r.code, 2);
  assert.equal(r.outcome, 'refused-ahead');
  assert.deepEqual(r.paths, [RB]);
});

test('publishPaths refuses a missing message, a directory, a path outside the checkout and an unknown path', () => {
  const f = pathFixture();
  const run = (paths, message = 'm') => publishPaths({ mainDir: f.main, paths, message, ...quiet });
  assert.equal(run([RB], '').outcome, 'refused-usage');
  assert.equal(run(['docs/runbooks']).outcome, 'refused-usage');
  assert.equal(run([join(f.root, 'elsewhere.md')]).outcome, 'refused-usage');
  assert.equal(run(['docs/runbooks/nope.md']).outcome, 'refused-usage');
});

test('publishPaths refuses a linked worktree', () => {
  const f = pathFixture();
  const wt = join(f.root, 'wt');
  git(f.main, 'worktree', 'add', '-q', '-b', 'feature', wt);
  const r = publishPaths({ mainDir: wt, paths: [RB], message: 'm', ...quiet });
  assert.equal(r.outcome, 'refused-worktree');
});

test('parsePushMasterArgs reads paths and every message spelling', () => {
  assert.deepEqual(parsePushMasterArgs(['a.md', '-m', 'msg', 'b.md']), {
    paths: ['a.md', 'b.md'],
    message: 'msg',
  });
  assert.deepEqual(parsePushMasterArgs(['--message=x y', 'a.md']), {
    paths: ['a.md'],
    message: 'x y',
  });
  assert.deepEqual(parsePushMasterArgs(['--message', 'z', '--', '-odd.md']), {
    paths: ['-odd.md'],
    message: 'z',
  });
});

test('settleMainAfterPublish leaves MAIN alone when it carries commits origin lacks', () => {
  const f = pathFixture();
  git(f.main, 'commit', '-q', '--allow-empty', '-m', 'local only');
  git(f.main, 'switch', '--detach');
  const s = settleMainAfterPublish(f.main, [], git(f.bare, 'rev-parse', 'master'));
  assert.equal(s.settled, false);
  assert.match(s.reason, /local-only commits/);
});

test('the CLI publishes `<paths…> -m <msg>` and exits 0', () => {
  const f = pathFixture();
  writeFileSync(join(f.main, RB), 'cli edit\n');
  const cli = fileURLToPath(new URL('../push-master.mjs', import.meta.url));
  const r = spawnSync(process.execPath, [cli, RB, '-m', 'docs: cli'], {
    cwd: f.main,
    encoding: 'utf8',
    env: { ...process.env, HUSKY: '' },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /published docs\/runbooks\/rb\.md/);
  assert.equal(git(f.bare, 'show', `master:${RB}`), 'cli edit');
});

// ── plan 5781: published bytes are written back so MAIN's mirror can catch up ────────────────

test('5781: bytes the publish reshaped (a formatter stand-in) are written back and MAIN settles', () => {
  const f = pathFixture();
  writeFileSync(join(f.main, RB), 'one\n   two\nthree\n');
  // The real publish formats the tree it commits; this seam publishes the reshaped bytes the
  // same way, so the disk still holds the text as typed.
  const _publish = (o) => publishToMaster({ ...o, changes: { [RB]: 'one\ntwo\nthree\n' } });
  const r = publishPaths({ mainDir: f.main, paths: [RB], message: 'docs: rb', _publish, ...quiet });
  assert.equal(r.outcome, 'published', JSON.stringify(r));
  assert.deepEqual(r.wroteBack, [RB]);
  assert.equal(r.settled, true);
  assert.equal(readFileSync(join(f.main, RB), 'utf8'), 'one\ntwo\nthree\n');
  assert.equal(git(f.main, 'status', '--porcelain'), '');
});

test('5781: a file the session changed after the read is never written back', () => {
  const f = pathFixture();
  writeFileSync(join(f.main, RB), 'typed\n');
  const _publish = (o) => {
    writeFileSync(join(f.main, RB), 'typed, then edited again\n');
    return publishToMaster({ ...o, changes: { [RB]: 'typed reshaped\n' } });
  };
  const r = publishPaths({ mainDir: f.main, paths: [RB], message: 'docs: rb', _publish, ...quiet });
  assert.equal(r.outcome, 'published', JSON.stringify(r));
  assert.deepEqual(r.wroteBack, []);
  assert.equal(r.settled, false);
  assert.equal(readFileSync(join(f.main, RB), 'utf8'), 'typed, then edited again\n');
});

test("5781: a publish refused a settle by another session's dirt is absorbed by the next heal", () => {
  const HO = 'docs/handoff/ledger.md'; // a .prettierignored path: only the merge reshapes it
  const f = pathFixture();
  mkdirSync(join(f.main, 'docs', 'handoff'), { recursive: true });
  writeFileSync(join(f.main, HO), 'l1\nl2\nl3\n');
  writeFileSync(join(f.main, 'docs', 'runbooks', 'foreign.md'), 'f0\n');
  git(f.main, 'add', '.');
  git(f.main, 'commit', '-qm', 'seed ledger');
  git(f.main, 'push', '-q', 'origin', 'master');
  git(f.sibling, 'pull', '-q', 'origin', 'master');
  // Origin moves on both paths; MAIN carries another session's unpublished note on foreign.md.
  f.siblingEdit(HO, 'L1\nl2\nl3\n');
  f.siblingEdit('docs/runbooks/foreign.md', 'f1\n');
  writeFileSync(join(f.main, 'docs', 'runbooks', 'foreign.md'), 'f0 plus a note\n');
  writeFileSync(join(f.main, HO), 'l1\nl2\nL3\n');
  const r = publishPaths({ mainDir: f.main, paths: [HO], message: 'docs: ledger', ...quiet });
  assert.equal(r.outcome, 'published', JSON.stringify(r));
  assert.equal(r.settled, false, 'foreign.md blocks the fast-forward');
  assert.equal(readFileSync(join(f.main, HO), 'utf8'), 'L1\nl2\nL3\n', 'written back');
  // Origin edits the ledger once more; then the foreign note is put aside and MAIN heals.
  git(f.sibling, 'pull', '-q', 'origin', 'master');
  f.siblingEdit(HO, 'L1\nL2\nL3\n');
  const blocked = healMasterSync(f.main);
  assert.equal(blocked[0].status, 'blocked');
  assert.match(
    blocked[0].detail,
    /docs\/runbooks\/foreign\.md: working bytes were never published/,
  );
  assert.doesNotMatch(blocked[0].detail, /kept as unpublished work/, 'no second listing');
  assert.deepEqual(blocked[0].kept, ['docs/runbooks/foreign.md']);
  // The blocked run already took the ledger: rewritten to origin's bytes, staged at the target.
  assert.match(blocked[0].detail, /absorbed as published: docs\/handoff\/ledger\.md \(rewritten/);
  assert.equal(readFileSync(join(f.main, HO), 'utf8'), 'L1\nL2\nL3\n');
  writeFileSync(join(f.main, 'docs', 'runbooks', 'foreign.md'), 'f0\n');
  const healed = healMasterSync(f.main);
  assert.equal(healed[0].status, 'fixed', JSON.stringify(healed));
  assert.match(healed[0].detail, /absorbed as published: docs\/handoff\/ledger\.md/);
  assert.equal(git(f.main, 'rev-parse', 'HEAD'), git(f.bare, 'rev-parse', 'master'));
  assert.equal(git(f.main, 'status', '--porcelain'), '');
  assert.equal(readFileSync(join(f.main, HO), 'utf8'), 'L1\nL2\nL3\n');
});

test('5781: write-back never follows a symlink out of the checkout', (t) => {
  const f = pathFixture();
  const outside = join(f.root, 'outside.md');
  writeFileSync(outside, 'typed\n');
  rmSync(join(f.main, RB));
  try {
    symlinkSync(outside, join(f.main, RB));
  } catch (e) {
    // A file symlink needs a Windows privilege and a junction only links folders (plan 6933).
    // Only the "this environment will not make a link" errnos skip; anything else is real.
    if (!['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(e.code)) throw e;
    t.skip(`cannot create a file symlink in this environment (${e.code})`);
    return;
  }
  const _publish = (o) => publishToMaster({ ...o, changes: { [RB]: 'typed reshaped\n' } });
  const r = publishPaths({ mainDir: f.main, paths: [RB], message: 'docs: rb', _publish, ...quiet });
  assert.equal(r.outcome, 'published', JSON.stringify(r));
  assert.deepEqual(r.wroteBack, []);
  assert.equal(readFileSync(outside, 'utf8'), 'typed\n', 'the link target is untouched');
});

const INDEX = 'docs/INDEX.md';
const WIDGET = 'docs/superpowers/specs/widget.md';
const GADGET = 'docs/superpowers/specs/gadget.md';

function specFixture() {
  const f = pathFixture();
  mkdirSync(join(f.main, WIDGET, '..'), { recursive: true });
  writeFileSync(join(f.main, '.prettierignore'), `${INDEX}\n`);
  writeFileSync(
    join(f.main, INDEX),
    `# Index\n\n${renderSpecsBlock([])}\n\n## Plans\n\nWidget plans.\n`,
  );
  writeFileSync(join(f.main, WIDGET), '# Widget design\n');
  git(f.main, 'add', '.');
  git(f.main, 'commit', '-qm', 'seed widget spec');
  git(f.main, 'push', '-q', 'origin', 'master');
  git(f.sibling, 'pull', '-q', 'origin', 'master');
  return f;
}

function originIndex(f) {
  return treeReaderAt(f.bare, 'master').read(INDEX);
}

function assertCurrentOriginIndex(f) {
  const io = ioFromReader(treeReaderAt(f.bare, 'master'));
  assert.equal(io.read(INDEX), regenerateIndexContent(io));
}

function publishFixturePaths(f, paths, options = {}) {
  return publishPaths({
    mainDir: f.main,
    paths,
    message: 'docs: widget and gadget',
    ...quiet,
    ...options,
  });
}

test('7363 A: a new spec and its index publish in one commit and settle MAIN', () => {
  const f = specFixture();
  const tip = git(f.bare, 'rev-parse', 'master');
  writeFileSync(join(f.main, GADGET), '# Gadget design\n');
  const logs = [];
  const r = publishFixturePaths(f, [GADGET], { log: (line) => logs.push(line) });
  assert.equal(r.code, 0);
  assert.equal(r.outcome, 'published');
  assert.equal(git(f.bare, 'rev-parse', 'master'), r.sha);
  assert.equal(git(f.bare, 'show', '-s', '--format=%P', r.sha), tip);
  assert.deepEqual(
    git(f.bare, 'diff-tree', '--no-commit-id', '--name-only', '-r', r.sha).split('\n'),
    [INDEX, GADGET],
  );
  assertCurrentOriginIndex(f);
  assert.ok(originIndex(f).includes('- `gadget.md` — Gadget design\n'));
  assert.equal(r.indexRefreshed, true);
  assert.ok(logs.some((line) => line.includes(`published ${GADGET}, ${INDEX}`)));
  assert.equal(git(f.main, 'rev-parse', 'HEAD'), r.sha);
  assert.equal(git(f.main, 'status', '--porcelain'), '');
  assert.equal(readFileSync(join(f.main, INDEX), 'utf8'), originIndex(f));
});

test('7363 B: a sibling spec already on origin is included in the refresh', () => {
  const f = specFixture();
  const siblingSpec = 'docs/superpowers/specs/widget-addon.md';
  writeFileSync(join(f.sibling, siblingSpec), '# Widget addon design\n');
  const siblingIo = overlayIo(ioFromReader(treeReaderAt(f.sibling, 'HEAD')), {
    [siblingSpec]: '# Widget addon design\n',
  });
  f.siblingEdit(INDEX, regenerateIndexContent(siblingIo));

  writeFileSync(join(f.main, GADGET), '# Gadget design\n');
  const r = publishFixturePaths(f, [GADGET]);
  assert.equal(r.outcome, 'published');
  assertCurrentOriginIndex(f);
  assert.ok(originIndex(f).includes('- `widget-addon.md` — Widget addon design\n'));
  assert.ok(originIndex(f).includes('- `gadget.md` — Gadget design\n'));
});

test('7363 C: a deleted spec and its bullet disappear in the same commit', () => {
  const f = specFixture();
  f.siblingEdit(INDEX, regenerateIndexContent(ioFromReader(treeReaderAt(f.bare, 'master'))));
  git(f.main, 'pull', '-q', 'origin', 'master');
  assert.ok(originIndex(f).includes('- `widget.md` — Widget design\n'));
  rmSync(join(f.main, WIDGET));

  const r = publishFixturePaths(f, [WIDGET]);
  assert.equal(r.outcome, 'published');
  assert.deepEqual(
    git(f.bare, 'diff-tree', '--no-commit-id', '--name-only', '-r', r.sha).split('\n'),
    [INDEX, WIDGET],
  );
  assertCurrentOriginIndex(f);
  assert.ok(!originIndex(f).includes('`widget.md`'));
});

test('7363 D: the index uses the formatted spec title', () => {
  const f = specFixture();
  writeFileSync(join(f.main, GADGET), '# Gadget *beta* design\n');
  const r = publishFixturePaths(f, [GADGET]);
  assert.equal(r.outcome, 'published');
  assert.equal(git(f.bare, 'show', `master:${GADGET}`), '# Gadget _beta_ design');
  assert.ok(originIndex(f).includes('- `gadget.md` — Gadget _beta_ design\n'));
  assertCurrentOriginIndex(f);
});

test('7363 E: a named index retains an edit outside the region and settles MAIN', () => {
  const f = specFixture();
  const tip = git(f.bare, 'rev-parse', 'master');
  writeFileSync(join(f.main, INDEX), originIndex(f).replace('Widget plans.', 'Gadget plans.'));
  writeFileSync(join(f.main, GADGET), '# Gadget design\n');
  const r = publishFixturePaths(f, [INDEX, GADGET]);
  assert.equal(r.outcome, 'published');
  assert.equal(git(f.bare, 'show', '-s', '--format=%P', r.sha), tip);
  assert.ok(originIndex(f).includes('Gadget plans.\n'));
  assert.ok(originIndex(f).includes('- `gadget.md` — Gadget design\n'));
  assertCurrentOriginIndex(f);
  assert.equal(git(f.main, 'rev-parse', 'HEAD'), r.sha);
  assert.equal(git(f.main, 'status', '--porcelain'), '');
});

test('7363 F: a named index changed on origin retains both outside edits through the merge', () => {
  const f = specFixture();
  const baseIndex = originIndex(f);
  f.siblingEdit(INDEX, baseIndex.replace('# Index', '# Widget and gadget index'));
  writeFileSync(join(f.main, INDEX), baseIndex.replace('Widget plans.', 'Gadget plans.'));
  writeFileSync(join(f.main, GADGET), '# Gadget design\n');
  const logs = [];
  const r = publishFixturePaths(f, [INDEX, GADGET], { log: (line) => logs.push(line) });
  assert.equal(r.code, 0);
  assert.equal(r.outcome, 'published');
  assert.equal(
    originIndex(f),
    baseIndex
      .replace('# Index', '# Widget and gadget index')
      .replace('Widget plans.', 'Gadget plans.'),
  );
  assert.ok(
    logs.some((line) =>
      /docs\/INDEX\.md: origin changed docs\/INDEX\.md since your base/.test(line),
    ),
  );
  assert.equal(r.indexRefreshed, false);
});

test('7363 G: a refresh error leaves the index unchanged and the spec publishes', () => {
  const f = specFixture();
  const indexBlob = git(f.bare, 'rev-parse', `master:${INDEX}`);
  writeFileSync(join(f.main, GADGET), '# Gadget design\n');
  const logs = [];
  const r = publishFixturePaths(f, [GADGET], {
    // front-door-ok: inject a failure at the refresh seam to exercise the publish fallback.
    _refreshIndex: () => {
      throw new Error('boom');
    },
    log: (line) => logs.push(line),
  });
  assert.equal(r.code, 0);
  assert.equal(r.outcome, 'published');
  assert.equal(r.indexRefreshed, false);
  assert.equal(git(f.bare, 'show', `master:${GADGET}`), '# Gadget design');
  assert.equal(git(f.bare, 'rev-parse', `master:${INDEX}`), indexBlob);
  assert.ok(
    logs.some((line) => /docs\/INDEX\.md: its SPECS region was not refreshed \(boom\)/.test(line)),
  );
});

test('7363 H: a runbook skips the refresh and a spec never creates a missing index', () => {
  const f = specFixture();
  const indexBlob = git(f.bare, 'rev-parse', `master:${INDEX}`);
  let calls = 0;
  writeFileSync(join(f.main, RB), 'Widget runbook\n');
  const r = publishFixturePaths(f, [RB], {
    // front-door-ok: observe whether a runbook-only publish invokes the refresh seam.
    _refreshIndex: () => {
      calls++;
    },
  });
  assert.equal(r.outcome, 'published');
  assert.equal(r.indexRefreshed, false);
  assert.equal(calls, 0);
  assert.equal(git(f.bare, 'rev-parse', `master:${INDEX}`), indexBlob);

  const withoutIndex = pathFixture();
  mkdirSync(join(withoutIndex.main, GADGET, '..'), { recursive: true });
  writeFileSync(join(withoutIndex.main, GADGET), '# Gadget design\n');
  const spec = publishFixturePaths(withoutIndex, [GADGET]);
  assert.equal(spec.outcome, 'published');
  assert.equal(spec.indexRefreshed, false);
  assert.ok(
    !git(withoutIndex.bare, 'ls-tree', '-r', '--name-only', 'master').split('\n').includes(INDEX),
  );
});

// ── plan 7369: the push table's publish checks run before the publish ─────────────────────────

const CHECK_STUB = [
  "import { readFileSync } from 'node:fs';",
  "const files = readFileSync(0, 'utf8').split('\\n').filter(Boolean);",
  "const bad = files.filter((f) => readFileSync(f, 'utf8').includes('FORBIDDEN-WORD'));",
  "for (const f of bad) console.log('stub: FINDING ' + f);",
  'process.exit(bad.length ? 3 : 0);',
  '',
].join('\n');

function checkFixture({ withRow = true } = {}) {
  const f = pathFixture();
  writeFileSync(join(f.main, 'check-stub.mjs'), CHECK_STUB);
  const steps = withRow
    ? [
        {
          name: 'word-check',
          mode: 'block',
          argv: ['node', 'check-stub.mjs'],
          publishArgv: ['node', 'check-stub.mjs'],
          refs: 'any',
          args: 'changed-stdin',
          changed: '^docs/.*\\.md$',
          refuseOn: [3],
          owner: 'core',
        },
      ]
    : [
        {
          name: 'plain',
          mode: 'print',
          argv: ['node', 'check-stub.mjs'],
          refs: 'any',
          args: 'none',
          owner: 'core',
        },
      ];
  writeFileSync(join(f.main, 'coord.config.json'), JSON.stringify({ prePush: { steps } }));
  git(f.main, 'add', '.');
  git(f.main, 'commit', '-qm', 'seed check config');
  git(f.main, 'push', '-q', 'origin', 'master');
  return f;
}

test('7369: a publish a push-table check refuses pushes nothing and leaves MAIN where it was', () => {
  const f = checkFixture();
  const originTip = git(f.bare, 'rev-parse', 'master');
  const head = git(f.main, 'rev-parse', 'HEAD');
  writeFileSync(join(f.main, RB), 'a FORBIDDEN-WORD here\n');
  const logs = [];
  const r = publishPaths({
    mainDir: f.main,
    paths: [RB],
    message: 'docs: rb',
    log: (m) => logs.push(m),
  });
  assert.equal(r.code, 2);
  assert.equal(r.outcome, 'refused-check');
  assert.deepEqual(r.paths, [RB]);
  assert.deepEqual(r.checks, [{ name: 'word-check', code: 3 }]);
  assert.ok(logs.includes(`stub: FINDING ${RB}`), logs.join('|'));
  assert.ok(
    logs.some((l) => l.startsWith('push-master: NOT published: the word-check check refused')),
  );
  assert.equal(git(f.bare, 'rev-parse', 'master'), originTip, 'origin did not move');
  assert.equal(git(f.main, 'rev-parse', 'HEAD'), head, 'MAIN HEAD did not move');
});

test('7369: the same publish without the word publishes', () => {
  const f = checkFixture();
  writeFileSync(join(f.main, RB), 'clean text\n');
  const r = publishPaths({ mainDir: f.main, paths: [RB], message: 'docs: rb', ...quiet });
  assert.equal(r.outcome, 'published', JSON.stringify(r));
  assert.equal(git(f.bare, 'show', `master:${RB}`), 'clean text');
});

test('7369: a fixture with no publish row publishes exactly as before', () => {
  const f = checkFixture({ withRow: false });
  writeFileSync(join(f.main, RB), 'a FORBIDDEN-WORD here\n');
  const logs = [];
  const r = publishPaths({
    mainDir: f.main,
    paths: [RB],
    message: 'docs: rb',
    log: (m) => logs.push(m),
  });
  assert.equal(r.outcome, 'published', JSON.stringify(r));
  assert.ok(!logs.some((l) => /FINDING|NOT published|publish: /.test(l)), logs.join('|'));
});

// ── append-only ledgers: two sessions that each add an entry both keep it ─────────────────────

const LEDGER = 'docs/handoff/ledger.md';
const entry = (slug, body = `body of ${slug}`, day = '2026-01-02') =>
  `- ${day} [tag] \`${slug}\` — ${body}`;

// Three layouts: rows under a causes heading and an entries heading, a lone H1 with an intro and
// entries that run over several lines, and entries grouped at two heading levels.
const LAYOUTS = {
  'causes and entries': (add = []) =>
    [
      '# Ledger',
      '',
      'Intro text.',
      '',
      '## Causes',
      '',
      'Read so far: all.',
      '',
      '- `a-cause` — why · seen: latent',
      '',
      '## Entries',
      ...add,
      entry('old-one'),
      entry('old-two'),
      '',
    ].join('\n'),
  'one heading': (add = []) =>
    [
      '# Ledger',
      '',
      'Intro text',
      'on two lines.',
      '',
      ...add,
      '- 2026-01-01 `old-one` — starts here',
      '  and goes on here.',
      '- **An old note with no slug.** Text.',
      '',
      '  A second paragraph of it.',
      '',
    ].join('\n'),
  'two levels': (add = []) =>
    [
      '# Ledger',
      '',
      '## Entries',
      entry('unfiled'),
      '',
      '### 1. First group',
      '',
      ...add,
      entry('old-one'),
      '### 2. Second group',
      '',
      entry('old-two'),
      '',
      '## Low priority',
      '',
      entry('old-three'),
      '',
    ].join('\n'),
};
const layout = LAYOUTS['causes and entries'];

function ledgerFixture(text = layout(), { listed = true } = {}) {
  const f = fixture();
  mkdirSync(join(f.main, 'docs', 'handoff'), { recursive: true });
  writeFileSync(join(f.main, '.prettierignore'), 'docs/handoff/\n');
  writeFileSync(
    join(f.main, 'coord.config.json'),
    JSON.stringify(listed ? { appendOnlyLedgers: [LEDGER] } : {}),
  );
  writeFileSync(join(f.main, LEDGER), text);
  git(f.main, 'add', '.');
  git(f.main, 'commit', '-qm', 'seed ledger');
  git(f.main, 'push', '-q', 'origin', 'master');
  git(f.sibling, 'pull', '-q', 'origin', 'master');
  const siblingWrites = (body) => {
    writeFileSync(join(f.sibling, LEDGER), body);
    git(f.sibling, 'commit', '-qam', 'sibling ledger');
    git(f.sibling, 'push', '-q', 'origin', 'master');
    return git(f.sibling, 'rev-parse', 'HEAD');
  };
  const write = (body) => writeFileSync(join(f.main, LEDGER), body);
  const disk = () => readFileSync(join(f.main, LEDGER), 'utf8');
  const origin = () => treeReaderAt(f.bare, 'master').read(LEDGER);
  const publish = (options = {}) => {
    const logs = [];
    const r = publishPaths({
      mainDir: f.main,
      paths: [LEDGER],
      message: 'docs: ledger',
      log: (m) => logs.push(m),
      ...options,
    });
    return { r, logs, last: logs.at(-1) };
  };
  return { ...f, siblingWrites, write, disk, origin, publish };
}

for (const [name, build] of Object.entries(LAYOUTS)) {
  for (const [first, second] of [
    ['mine-a', 'mine-b'],
    ['mine-b', 'mine-a'],
  ]) {
    test(`ledger with ${name}: ${second} joins ${first} at the same place`, () => {
      const f = ledgerFixture(build());
      const lines = (slug) => [entry(slug), '  with a second line.'];
      f.siblingWrites(build(lines(first)));
      f.write(build(lines(second)));
      const { r, last } = f.publish();
      assert.equal(r.outcome, 'published', JSON.stringify(r));
      assert.deepEqual(r.recovered, [LEDGER]);
      assert.equal(f.origin(), build([...lines(second), ...lines(first)]));
      assert.equal(f.disk(), f.origin(), 'the joined text is back on disk');
      assert.equal(git(f.main, 'status', '--porcelain'), '');
      assert.match(last, new RegExp(`\\+2 -0 lines.*added ${second}`));
    });
  }
}

test('ledger: an entry origin deleted at the same place stays deleted', () => {
  const f = ledgerFixture();
  f.siblingWrites(layout([entry('theirs')]).replace(`${entry('old-one')}\n`, ''));
  f.write(layout([entry('mine')]));
  const { r } = f.publish();
  assert.equal(r.outcome, 'published', JSON.stringify(r));
  assert.equal(
    f.origin(),
    layout([entry('mine'), entry('theirs')]).replace(`${entry('old-one')}\n`, ''),
  );
});

test('ledger: an entry both sides carry appears once', () => {
  const f = ledgerFixture();
  f.siblingWrites(layout([entry('theirs'), entry('shared')]));
  f.write(layout([entry('mine'), entry('shared'), entry('mine')]));
  const { r } = f.publish();
  assert.equal(r.outcome, 'published', JSON.stringify(r));
  assert.equal(f.origin(), layout([entry('mine'), entry('theirs'), entry('shared')]));
});

test('ledger: an addition below a surviving neighbour lands below it', () => {
  const f = ledgerFixture();
  const bottom = (add) =>
    layout().replace(`${entry('old-two')}\n`, `${[entry('old-two'), ...add].join('\n')}\n`);
  f.siblingWrites(bottom([entry('theirs')]));
  f.write(bottom([entry('mine')]));
  const { r } = f.publish();
  assert.equal(r.outcome, 'published', JSON.stringify(r));
  assert.equal(f.origin(), bottom([entry('mine'), entry('theirs')]));
});

test('ledger: whole entries without a slug are placed; a changed one stays a conflict', () => {
  const build = LAYOUTS['one heading'];
  const f = ledgerFixture(build());
  const shared = '- 2026-01-02 [test] the same daily line from both';
  const myLines = ['- 2026-01-02 (plan 1) **my remark** text', '  and its second line.'];
  const theirLine = '- 2026-01-02 **their remark** text';
  f.siblingWrites(build([theirLine, shared]));
  f.write(build([...myLines, shared]));
  const added = f.publish();
  assert.equal(added.r.outcome, 'published', JSON.stringify(added.r));
  assert.deepEqual(added.r.recovered, [LEDGER]);
  const both = build([...myLines, theirLine, shared]);
  assert.equal(f.origin(), both);
  assert.equal(f.disk(), both);
  assert.match(added.last, /entries: 1 more/);
  assert.doesNotMatch(added.logs.join('\n'), /remark|daily line/);

  // The same repo: origin takes one more entry while this session rewrites a slugless one.
  git(f.sibling, 'pull', '-q', 'origin', 'master');
  const tip = f.siblingWrites(build(['- 2026-01-03 newer remark', ...myLines, theirLine, shared]));
  // Each edit clashes with origin's new top entry and rewrites a slugless one besides.
  const mine = '- 2026-01-03 my newer remark';
  for (const changed of [
    both.replace(myLines[0], `${myLines[0]}, rewritten`),
    build([mine, ...myLines, `${theirLine}, rewritten`, shared]),
    build([mine, myLines[0], '  and another second line.', theirLine, shared]),
  ]) {
    f.write(changed);
    const { r } = f.publish();
    assert.equal(r.outcome, 'conflict', JSON.stringify(r));
    assert.equal(git(f.bare, 'rev-parse', 'master'), tip, 'origin untouched');
    assert.equal(f.disk(), changed, 'the disk is untouched');
  }
});

const theirs = () => layout([entry('theirs')]);
for (const [name, theirText, myText, options] of [
  ['a modified entry', theirs(), layout([entry('mine')]).replace('body of old-one', 'changed')],
  ['a deleted entry', theirs(), layout([entry('mine')]).replace(`${entry('old-one')}\n`, '')],
  [
    'a moved entry',
    theirs(),
    layout([entry('mine'), entry('old-two')]).replace(
      `${entry('old-one')}\n${entry('old-two')}\n`,
      `${entry('old-one')}\n`,
    ),
  ],
  ['other text beside the entry', theirs(), layout([entry('mine'), '', 'A loose remark.', ''])],
  [
    'two texts for one slug',
    layout([entry('same', 'their text')]),
    layout([entry('same', 'my text')]),
  ],
  ['a second text for a slug the base has', theirs(), layout([entry('old-two', 'a newer text')])],
  ['a renamed section', theirs().replace('## Entries', '## Open entries'), layout([entry('mine')])],
  [
    'a heading origin put at the same place',
    layout(['### New group', entry('theirs')]),
    layout([entry('mine')]),
  ],
  [
    'an anchor origin now has twice',
    theirs().replace('## Entries', '## Entries\n\n## Entries'),
    layout([entry('mine')]),
  ],
  ['a file that is not listed', theirs(), layout([entry('mine')]), { listed: false }],
]) {
  test(`ledger: ${name} stays an ordinary conflict`, () => {
    const f = ledgerFixture(layout(), options);
    const tip = f.siblingWrites(theirText);
    f.write(myText);
    const { r, last } = f.publish();
    assert.equal(r.code, 1, JSON.stringify(r));
    assert.equal(r.outcome, 'conflict');
    assert.deepEqual(r.paths, [LEDGER]);
    assert.equal(git(f.bare, 'rev-parse', 'master'), tip, 'origin untouched');
    assert.equal(f.disk(), myText, 'the disk is untouched');
    assert.match(last, /NOT published/);
    assert.match(last, /Do not write a whole copy of origin's file over the one on disk/);
  });
}

test('ledger: the additions are placed again when origin moves during the recovery', () => {
  const f = ledgerFixture();
  f.siblingWrites(theirs());
  f.write(layout([entry('mine')]));
  let calls = 0;
  let raced = false;
  const _publish = (o) => {
    calls++;
    if (!o.mutate) return publishToMaster(o);
    const mutate = (reader) => {
      const next = o.mutate(reader);
      if (!raced) {
        raced = true;
        f.siblingWrites(layout([entry('later'), entry('theirs')]));
      }
      return next;
    };
    return publishToMaster({ ...o, mutate });
  };
  const { r } = f.publish({ _publish });
  assert.equal(r.outcome, 'published', JSON.stringify(r));
  assert.equal(calls, 2, 'the ordinary merge ran first');
  assert.equal(f.origin(), layout([entry('mine'), entry('later'), entry('theirs')]));
});

test('ledger: a clash that appears during the recovery is a conflict and pushes nothing', () => {
  const f = ledgerFixture();
  f.siblingWrites(theirs());
  f.write(layout([entry('mine')]));
  let tip;
  const _publish = (o) => {
    if (o.mutate) tip = f.siblingWrites(layout([entry('mine', 'their text')]));
    return publishToMaster(o);
  };
  const { r } = f.publish({ _publish });
  assert.equal(r.outcome, 'conflict', JSON.stringify(r));
  assert.deepEqual(r.paths, [LEDGER]);
  assert.equal(git(f.bare, 'rev-parse', 'master'), tip);
});

test('ledger: an edit made after the read survives the recovery and is named', () => {
  const f = ledgerFixture();
  f.siblingWrites(theirs());
  f.write(layout([entry('mine')]));
  const later = layout([entry('another-session'), entry('mine')]);
  const _publish = (o) => {
    f.write(later);
    return publishToMaster(o);
  };
  const { r, last } = f.publish({ _publish });
  assert.equal(r.outcome, 'published', JSON.stringify(r));
  assert.equal(f.disk(), later);
  assert.deepEqual(r.wroteBack, []);
  assert.deepEqual(r.changedSinceRead, [LEDGER]);
  assert.match(last, /changed on disk after it was read/);
});

// ── the last line says what happened to the edit ──────────────────────────────────────────────

test('outcome: a displaced edit is not called published; the line names what the file held', () => {
  const f = ledgerFixture();
  // Session A wrote its entry; session B then wrote its own whole file over it and published.
  f.write(layout([entry('session-a')]));
  f.siblingWrites(layout([entry('session-b', 'PRIVATE WORDS')]));
  f.write(layout([entry('session-b', 'PRIVATE WORDS')]));
  const { r, logs, last } = f.publish();
  assert.equal(r.code, 0);
  assert.equal(r.outcome, 'nothing-to-publish');
  assert.equal(r.noopReason, 'already-present');
  assert.deepEqual(r.captured, { added: 1, removed: 0 });
  assert.match(last, /nothing to publish.*already carries.*\+1 -0 lines.*added session-b/);
  assert.match(last, /Check that your own/);
  assert.doesNotMatch(logs.join('\n'), /session-a|PRIVATE WORDS/);
});

test('outcome: a file with no edit in it says so', () => {
  const f = ledgerFixture();
  const { r, last } = f.publish();
  assert.equal(r.code, 0);
  assert.equal(r.noopReason, 'unchanged');
  assert.match(last, /nothing to publish.*held no edit when it was read/);
});

test('outcome: a removal made on a newer copy is unclear without its base', () => {
  const f = ledgerFixture();
  const newer = f.siblingWrites(theirs());
  const head = git(f.main, 'rev-parse', 'HEAD');
  f.write(layout()); // origin's newer text with `theirs` removed: the same bytes as HEAD
  const { r, last } = f.publish();
  assert.equal(r.code, 0);
  assert.equal(r.outcome, 'nothing-to-publish');
  assert.equal(r.noopReason, 'ambiguous-base');
  assert.ok(last.includes(head.slice(0, 9)), last);
  assert.ok(last.includes(`--base ${newer}`), last);
  assert.equal(f.origin(), theirs());
});

test('outcome: a removal made on a newer copy publishes with its base', () => {
  const f = ledgerFixture();
  const base = f.siblingWrites(theirs());
  git(f.main, 'fetch', '-q', 'origin');
  f.write(layout());
  const { r, last } = f.publish({ base });
  assert.equal(r.outcome, 'published', JSON.stringify(r));
  assert.equal(f.origin(), layout());
  assert.deepEqual(r.captured, { added: 0, removed: 1 });
  assert.deepEqual(r.published, { added: 0, removed: 1 });
  assert.match(last, /\+0 -1 lines.*removed theirs/);
});

test('outcome: a merge that adds nothing to a newer origin is unclear, not a success', () => {
  const f = ledgerFixture();
  f.siblingWrites(layout([entry('mine')]).replace(entry('old-two'), entry('old-two', 'closed')));
  f.write(layout([entry('mine')]));
  const { r } = f.publish();
  assert.equal(r.outcome, 'nothing-to-publish', JSON.stringify(r));
  assert.equal(r.noopReason, 'ambiguous-base');
});

test('outcome: an explicit base must be a commit id origin/master contains', () => {
  const f = ledgerFixture();
  f.write(layout([entry('mine')]));
  const tip = git(f.bare, 'rev-parse', 'master');
  const stray = git(f.main, 'commit-tree', 'HEAD^{tree}', '-m', 'never pushed');
  for (const base of ['', 'origin/master', 'HEAD', 'abc', '0'.repeat(40), stray]) {
    const { r } = f.publish({ base });
    assert.equal(r.code, 2, base);
    assert.equal(r.outcome, 'refused-usage', base);
  }
  assert.equal(git(f.bare, 'rev-parse', 'master'), tip);
});

test('outcome: a 4,370-line removal is counted exactly and names at most five entries', () => {
  const many = Array.from({ length: 4370 }, (_, i) => entry(`gone-${i}`));
  const f = ledgerFixture(layout(many));
  f.write(layout());
  const { r, logs, last } = f.publish();
  assert.equal(r.outcome, 'published', JSON.stringify(r));
  assert.deepEqual(r.captured, { added: 0, removed: 4370 });
  assert.deepEqual(r.published, { added: 0, removed: 4370 });
  assert.match(last, /\+0 -4370 lines/);
  assert.match(last, /4365 more/);
  assert.equal(logs.join('\n').match(/gone-\d+/g).length, 5);
});

test('outcome: the last line follows the mirror status and counts against the real parent', () => {
  const f = pathFixture();
  f.siblingEdit(RB, 'SIBLING-ONE\ntwo\nthree\nfour\nfive\n');
  const parent = git(f.bare, 'rev-parse', 'master');
  writeFileSync(join(f.main, RB), 'one\ntwo\nthree\nfour\nfive\nsix\n');
  const logs = [];
  const r = publishFixturePaths(f, [RB], { log: (m) => logs.push(m) });
  assert.equal(r.outcome, 'published', JSON.stringify(r));
  assert.deepEqual(r.published, { added: 1, removed: 0 });
  assert.match(logs.at(-2), /MAIN fast-forwarded/);
  assert.ok(logs.at(-1).includes(`published ${RB} as ${r.sha.slice(0, 9)}`), logs.at(-1));
  assert.ok(logs.at(-1).includes(parent.slice(0, 9)), logs.at(-1));
});

test('the CLI exits 3 for a completed no-op and keeps 1 and 2 for a conflict and a refusal', () => {
  const f = ledgerFixture();
  const cli = fileURLToPath(new URL('../push-master.mjs', import.meta.url));
  const run = (...extra) =>
    spawnSync(process.execPath, [cli, LEDGER, '-m', 'docs: cli', ...extra], {
      cwd: f.main,
      encoding: 'utf8',
      env: { ...process.env, HUSKY: '' },
    });
  const noop = run();
  assert.equal(noop.status, 3, noop.stderr);
  assert.match(noop.stderr.trim().split('\n').at(-1), /nothing to publish/);
  assert.equal(run('--base', 'nope').status, 2);
  f.siblingWrites(layout([entry('same', 'theirs')]));
  f.write(layout([entry('same', 'mine')]));
  const conflict = run();
  assert.equal(conflict.status, 1, conflict.stderr);
  assert.match(conflict.stderr.trim().split('\n').at(-1), /NOT published/);
});

test('parsePushMasterArgs reads an explicit base', () => {
  const want = { paths: ['a.md'], message: 'm', base: 'abc1234' };
  assert.deepEqual(parsePushMasterArgs(['a.md', '-m', 'm', '--base', 'abc1234']), want);
  assert.deepEqual(parsePushMasterArgs(['a.md', '-m', 'm', '--base=abc1234']), want);
  assert.equal(parsePushMasterArgs(['a.md', '-m', 'm', '--base']).base, '');
});
