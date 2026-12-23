// scripts/coord/landed-beside.test.mjs (plan 8466)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scrubGitRepoSelectors } from './child-env.mjs';
import { formatLandedBeside, landedBeside } from './landed-beside.mjs';
import { cleanGitEnv } from '../test-helpers/clean-git-env.mjs';

scrubGitRepoSelectors();

const CLI = fileURLToPath(new URL('./landed-beside.mjs', import.meta.url));
const OWN = '900-own';
const CONFIG = {
  seedShardDir: 'data/seed',
  land: { coordinationOnlyPathPrefixes: ['docs/handoff/'], overlapIgnorePaths: ['docs/'] },
};

/** A repo on `worktree-900-own`, cut from a master that holds `files`. */
function makeRepo(t, files = ['src/a.mjs', 'src/b.mjs', 'docs/n.md', 'data/seed/r.json']) {
  const dir = mkdtempSync(join(tmpdir(), 'landed-beside-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const g = (...a) =>
    execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', env: cleanGitEnv() }).trim();
  const write = (path, text) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  const commit = (subject, changes) => {
    for (const [path, text] of Object.entries(changes)) {
      if (text === null) rmSync(join(dir, path));
      else write(path, text);
    }
    g('add', '-A');
    g('commit', '-qm', subject);
    return g('rev-parse', '--short', 'HEAD');
  };
  const publish = () => g('update-ref', 'refs/remotes/origin/master', 'master');
  g('init', '-q', '-b', 'master');
  g('config', 'user.email', 't@example.invalid');
  g('config', 'user.name', 't');
  commit('base', {
    'coord.config.json': JSON.stringify(CONFIG),
    ...Object.fromEntries(files.map((path) => [path, 'one\ntwo\nthree\nfour\nfive\n'])),
  });
  publish();
  g('checkout', '-q', '-b', `worktree-${OWN}`);
  /** Land `changes` on master as another slug's merge, then come back to the branch. */
  const land = (slug, changes) => {
    g('checkout', '-q', '-b', `worktree-${slug}`, 'master');
    commit(`work of ${slug}`, changes);
    g('checkout', '-q', 'master');
    g('merge', '-q', '--no-ff', '-m', `Merge worktree-${slug}: done ${slug}`, `worktree-${slug}`);
    const sha = g('rev-parse', '--short', 'HEAD');
    publish();
    g('checkout', '-q', `worktree-${OWN}`);
    return sha;
  };
  const onMaster = (subject, changes) => {
    g('checkout', '-q', 'master');
    const sha = commit(subject, changes);
    publish();
    g('checkout', '-q', `worktree-${OWN}`);
    return sha;
  };
  return { dir, g, commit, land, onMaster, publish };
}

const top = (text) => `${text}\ntwo\nthree\nfour\nfive\n`;
const bottom = (text) => `one\ntwo\nthree\nfour\n${text}\n`;
const paths = (result) => result.files.map((f) => f.path);
const run = (...args) =>
  spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: cleanGitEnv() });

test('A6: names a code file another land changed, with the plan of that land', (t) => {
  const r = makeRepo(t);
  r.commit('mine', { 'src/a.mjs': top('mine') });
  const sha = r.land('901-other', { 'src/a.mjs': bottom('theirs') });
  const result = landedBeside({ dir: r.dir });
  assert.deepEqual(result.files, [
    {
      path: 'src/a.mjs',
      lands: [{ sha, planId: '901', slug: '901-other', subject: result.files[0].lands[0].subject }],
    },
  ]);
  const text = formatLandedBeside(result).join('\n');
  assert.match(text, new RegExp(`src/a\\.mjs: plan 901 \\(${sha}\\)`));
  assert.match(text, /show --first-parent <sha> -- <file>/);
  assert.match(text, /still agree/);
  assert.match(text, /tests/);
});

test('A6: still names it after the branch merged origin/master and the merge base moved', (t) => {
  const r = makeRepo(t);
  r.commit('mine', { 'src/a.mjs': top('mine') });
  const sha = r.land('901-other', { 'src/a.mjs': bottom('theirs') });
  r.g('merge', '-q', '--no-ff', '-m', 'update', 'origin/master');
  assert.equal(r.g('merge-base', 'origin/master', 'HEAD'), r.g('rev-parse', 'origin/master'));
  const result = landedBeside({ dir: r.dir });
  assert.deepEqual(paths(result), ['src/a.mjs']);
  assert.equal(result.files[0].lands[0].sha, sha);
  // the printed command shows that land's own change of the file
  assert.match(r.g('show', '--first-parent', sha, '--', 'src/a.mjs'), /\+theirs/);
});

test('A6: nothing is listed when no code file is shared', (t) => {
  const r = makeRepo(t);
  r.commit('mine', {
    'src/a.mjs': top('mine'),
    'docs/n.md': top('mine'),
    'data/seed/r.json': top('mine'),
  });
  // shared, but left out or data; and the code file another land changed is not one of mine
  r.land('901-other', {
    'src/b.mjs': top('theirs'),
    'docs/n.md': bottom('theirs'),
    'data/seed/r.json': bottom('theirs'),
  });
  assert.deepEqual(landedBeside({ dir: r.dir }).files, []);
  const cli = run('--dir', r.dir);
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(cli.stdout.trim().split('\n').length, 1);
  assert.match(cli.stdout, /no code file/);
  assert.deepEqual(formatLandedBeside(landedBeside({ dir: r.dir }), { quiet: true }), []);
});

test('a branch with no commit of its own lists nothing', (t) => {
  const r = makeRepo(t);
  r.land('901-other', { 'src/a.mjs': top('theirs') });
  assert.deepEqual(landedBeside({ dir: r.dir }), { cut: null, files: [] });
});

test('coordination commits on the branch and on master do not list anything', (t) => {
  const r = makeRepo(t);
  r.commit('chore(claim): mine', { 'docs/handoff/board.md': 'mine\n' });
  r.onMaster('chore(claim): theirs', { 'docs/handoff/board.md': 'theirs\n' });
  assert.deepEqual(landedBeside({ dir: r.dir }).files, []);
});

test('a direct master commit is shown by short sha and subject; a deleted file counts', (t) => {
  const r = makeRepo(t);
  r.commit('mine', { 'src/a.mjs': top('mine'), 'src/b.mjs': null });
  const first = r.onMaster('fix: a thing', { 'src/a.mjs': bottom('theirs') });
  const second = r.land('902-more', { 'src/b.mjs': bottom('theirs') });
  const result = landedBeside({ dir: r.dir });
  assert.deepEqual(paths(result), ['src/a.mjs', 'src/b.mjs']);
  assert.match(formatLandedBeside(result)[0], new RegExp(`${first} "fix: a thing"`));
  assert.match(formatLandedBeside(result)[1], new RegExp(`plan 902 \\(${second}\\)`));
});

test('a file master deleted, under an odd name, is named', (t) => {
  const odd = 'src/å b.mjs';
  const r = makeRepo(t, [odd]);
  r.commit('mine', { [odd]: top('mine') });
  r.land('901-other', { [odd]: null });
  assert.deepEqual(paths(landedBeside({ dir: r.dir })), [odd]);
});

test("the branch's own earlier land is not named, and another land before it still is", (t) => {
  const r = makeRepo(t);
  r.commit('phase one', { 'src/a.mjs': top('phase one') });
  const other = r.land('901-other', { 'src/b.mjs': bottom('theirs') });
  r.g('checkout', '-q', 'master');
  r.g('merge', '-q', '--no-ff', '-m', `Merge worktree-${OWN}: done ${OWN}`, `worktree-${OWN}`);
  r.publish();
  r.g('checkout', '-q', `worktree-${OWN}`);
  r.commit('phase two', { 'src/a.mjs': top('phase two'), 'src/b.mjs': top('phase two') });
  const result = landedBeside({ dir: r.dir });
  assert.deepEqual(paths(result), ['src/b.mjs']);
  assert.deepEqual(
    result.files[0].lands.map((l) => l.sha),
    [other],
  );
});

test('a long list is cut with a count', (t) => {
  const files = ['src/1.mjs', 'src/2.mjs', 'src/3.mjs'];
  const r = makeRepo(t, files);
  r.commit('mine', Object.fromEntries(files.map((p) => [p, top('mine')])));
  r.land('901-other', Object.fromEntries(files.map((p) => [p, bottom('theirs')])));
  const lines = formatLandedBeside(landedBeside({ dir: r.dir }), { limit: 2 });
  assert.equal(lines.length, 4);
  assert.match(lines[2], /\+1 more/);
});

test('CLI: a slug finds the work copy, --json prints the result', (t) => {
  const r = makeRepo(t);
  r.commit('mine', { 'src/a.mjs': top('mine') });
  r.land('901-other', { 'src/a.mjs': bottom('theirs') });
  const cli = spawnSync(process.execPath, [CLI, OWN, '--json'], {
    cwd: r.dir,
    encoding: 'utf8',
    env: cleanGitEnv(),
  });
  assert.equal(cli.status, 0, cli.stderr);
  assert.deepEqual(paths(JSON.parse(cli.stdout)), ['src/a.mjs']);
});

test('CLI: 1 when origin/master is missing or no work copy fits, 2 on a usage error', (t) => {
  const r = makeRepo(t);
  r.commit('mine', { 'src/a.mjs': top('mine') });
  assert.equal(run('--dir', r.dir).status, 0);
  r.g('update-ref', '-d', 'refs/remotes/origin/master');
  const missing = run('--dir', r.dir);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /origin\/master/);
  assert.equal(missing.stdout, '');
  assert.equal(run('901-none').status, 1);
  assert.equal(run().status, 2);
  assert.equal(run(OWN, '--dir', r.dir).status, 2);
  assert.equal(run('--nope').status, 2);
});
