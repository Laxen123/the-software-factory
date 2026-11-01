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
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';
import { fileURLToPath } from 'node:url';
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
  assert.equal(r.settled, false, 'disk differs from the merged result, so MAIN is left alone');
  assert.match(lines.join('\n'), /stay on disk until the next pull/);
  assert.equal(readFileSync(join(f.main, RB), 'utf8'), 'one\ntwo\nthree\nfour\nCALLER-FIVE\n');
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
