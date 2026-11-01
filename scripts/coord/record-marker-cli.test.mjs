// scripts/coord/record-marker-cli.test.mjs (plan 3586)
// Justification: record-marker-cli.mjs needs an isolated test of its exported git helper's env precedence.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commitMarkerCommit, git, runRecordFlow } from './record-marker-cli.mjs';
import { makeIsolatedRepo } from '../test-helpers/isolated-plan-repo.mjs';

// plan 5400: the routed (default) record flow reads the origin tip through a tree, builds the write
// as a change map and publishes it with coordWrite. A scratch repo with a real origin stands in
// for MAIN; the hooks are the minimal prepare/mutate pair every family implements.
test('runRecordFlow routed path publishes the hook change map to origin/master and never touches MAIN', () => {
  const repo = makeIsolatedRepo({
    prefix: 'record-marker-cli-routed',
    basename: '050-Infra-foo.md',
    body: '# plan\n',
  });
  try {
    const seen = [];
    const hooks = (mutate) => ({
      prepare: (tree) => {
        seen.push(tree.label);
        return { sf: 'docs/note.md' };
      },
      mutate,
      commitMessage: () => 'chore(test): routed record',
      report: (res) => (res.noop ? 9 : 0),
    });
    const head = repo.g('rev-parse', 'HEAD').trim();
    const before = repo.g('rev-parse', 'origin/master').trim();

    const code = runRecordFlow(
      { tool: 'record-test', MAIN: repo.dir, dry: false, noPush: false },
      hooks((tree, p) => ({ [p.sf]: `${tree.readText(p.sf) ?? ''}marker\n` })),
    );
    assert.equal(code, 0);
    assert.match(seen[0], /^origin\/master@[0-9a-f]{9}$/, 'prepare read the origin tip, not MAIN');
    repo.g('fetch', '-q', 'origin', 'master');
    assert.equal(repo.g('rev-list', '--count', `${before}..origin/master`).trim(), '1');
    assert.equal(repo.g('show', 'origin/master:docs/note.md'), 'marker\n');
    assert.match(repo.g('show', '-s', '--format=%B', 'origin/master'), /Coord-Write: record-test/);
    assert.equal(repo.g('rev-parse', 'HEAD').trim(), head, "MAIN's local master is untouched");

    // an empty change map is a clean no-op: nothing is published, the report hook sees noop
    const tip = repo.g('rev-parse', 'origin/master').trim();
    const noop = runRecordFlow(
      { tool: 'record-test', MAIN: repo.dir, dry: false, noPush: false },
      hooks(() => ({})),
    );
    assert.equal(noop, 9);
    repo.g('fetch', '-q', 'origin', 'master');
    assert.equal(repo.g('rev-parse', 'origin/master').trim(), tip);

    // a refusal from prepare is returned verbatim and publishes nothing
    const refused = runRecordFlow(
      { tool: 'record-test', MAIN: repo.dir, dry: false, noPush: false },
      { ...hooks(() => ({})), prepare: () => ({ code: 7 }) },
    );
    assert.equal(refused, 7);
  } finally {
    repo.cleanup();
  }
});

test('git preserves an explicit caller-supplied env', () => {
  const key = 'plan3586.caller-env';
  const value = 'caller-wins';
  const env = {
    ...process.env,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: key,
    GIT_CONFIG_VALUE_0: value,
  };

  assert.equal(git(['config', '--get', key], { env }).trim(), value);
});

// `{ ...process.env, HUSKY: '0' }` used to replace the wrapper's isolation wholesale;
// build this env from gitRepoIsolatedEnv() so ambient repo selectors cannot leak through.
test('commitMarkerCommit does not hand ambient repo selectors to git (plan 3586 review round 3)', () => {
  const priorGitDir = process.env.GIT_DIR;
  const priorGitWorkTree = process.env.GIT_WORK_TREE;
  const hadGitDir = Object.hasOwn(process.env, 'GIT_DIR');
  const hadGitWorkTree = Object.hasOwn(process.env, 'GIT_WORK_TREE');
  const recordedEnvs = [];

  try {
    process.env.GIT_DIR = '/tmp/plan3586-foreign/.git';
    process.env.GIT_WORK_TREE = '/tmp/plan3586-foreign';

    commitMarkerCommit('/tmp/plan3586-main', ['docs/x.md'], {
      commitMsg: 'test: record marker',
      noPush: true,
      _git: (_args, opts) => {
        recordedEnvs.push(opts.env);
        return ' M docs/x.md\n';
      },
      _gitRetry: (_main, _args, opts) => {
        recordedEnvs.push(opts.env);
      },
      _push: () => {},
    });

    assert.equal(recordedEnvs.length, 3);
    for (const env of recordedEnvs) {
      assert.ok(!('GIT_DIR' in env));
      assert.ok(!('GIT_WORK_TREE' in env));
      assert.equal(env.HUSKY, '0');
    }
  } finally {
    if (hadGitDir) process.env.GIT_DIR = priorGitDir;
    else delete process.env.GIT_DIR;
    if (hadGitWorkTree) process.env.GIT_WORK_TREE = priorGitWorkTree;
    else delete process.env.GIT_WORK_TREE;
  }
});
