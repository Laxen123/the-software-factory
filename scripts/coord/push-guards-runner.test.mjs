import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';
import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
const mkdtempSync = trackedMkdtempSync();
// Justification: the name-pair rule selects X.test.mjs for X.mjs; without it a later change to the runner selects no test at push (plan 5396 S6).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { cleanGitEnv } from '../test-helpers/clean-git-env.mjs';
const cli = resolve(import.meta.dirname, 'push-guards-runner.mjs');
const diff = pathToFileURL(resolve(import.meta.dirname, 'compute-push-diff.mjs')).href;
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), '5396-runner-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = cleanGitEnv();
  for (const key of [
    'PREPUSH_TRIGGER',
    'MAIN_TREE_CODE_PUSH_AUTHORIZED',
    'PP_WIKI_RETRY_BACKOFFS_SEC',
    'SWEEP_CHECKPOINT_PUSH',
    'PRE_PUSH_DIFF_GIT_BIN',
  ])
    delete env[key];
  const git = (...args) => {
    const r = spawnSync('git', args, { cwd: root, env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git('init', '-b', 'master');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'fixture');
  git('config', 'core.hooksPath', join(root, 'no-hooks'));
  const write = (file, text) => {
    mkdirSync(resolve(root, file, '..'), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  write('base.txt', 'base');
  git('add', '.');
  git('commit', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/master', base);
  git('checkout', '-b', 'worktree-fixture');
  const commit = (file = 'changed.txt') => {
    write(file, 'changed');
    git('add', file);
    git('commit', '-m', file);
    return git('rev-parse', 'HEAD');
  };
  let tip = commit();
  write(
    'preflight.mjs',
    `import {pushPreflight} from ${JSON.stringify(diff)}; import {readFileSync} from 'node:fs'; const r=pushPreflight(readFileSync(0,'utf8'),{invokedByGit:process.argv.includes('--invoked-by-git')}); if(r.message)console.log(r.message);process.exitCode=r.code;`,
  );
  const row = (name, code = 0, extra = {}) => ({
    name,
    mode: 'block',
    argv: [
      'node',
      '-e',
      `require('node:fs').appendFileSync('calls',${JSON.stringify(name + '\n')});console.log(${JSON.stringify(name)});process.exit(${code})`,
    ],
    refs: 'any',
    args: 'none',
    owner: 'core',
    ...extra,
  });
  const config = (steps, extra = {}) =>
    write('coord.config.json', JSON.stringify({ prePush: { steps }, ...extra }));
  const refs = (ref = 'worktree-fixture', sha = tip, remote = base) =>
    `refs/heads/local ${sha} refs/heads/${ref} ${remote}\n`;
  const run = (input = refs(), overrides = {}, args = ['scratch', '/tmp/local-only.git']) => {
    rmSync(join(root, 'calls'), { force: true });
    rmSync(join(root, '.git/gate-outcome-telemetry.log'), { force: true });
    const r = spawnSync(process.execPath, [cli, ...args], {
      cwd: root,
      env: { ...env, ...overrides },
      input,
      encoding: 'utf8',
    });
    const read = (file) =>
      existsSync(join(root, file)) ? readFileSync(join(root, file), 'utf8') : '';
    return {
      ...r,
      calls: read('calls'),
      telemetry: read('.git/gate-outcome-telemetry.log'),
      text: r.stdout + r.stderr,
    };
  };
  const preflight = row('push-preflight', 0, {
    argv: ['node', 'preflight.mjs'],
    args: 'refs-stdin',
  });
  return {
    root,
    git,
    write,
    row,
    config,
    refs,
    run,
    commit,
    base,
    preflight,
    setTip: (sha) => {
      tip = sha;
    },
  };
}
test('coord, deletion, drain-status and sweep-checkpoint pass before a missing table', (t) => {
  const f = fixture(t);
  for (const ref of ['refs/coord/x', 'refs/heads/coord/x'])
    assert.equal(f.run(`l abc ${ref} old\n`).status, 0);
  assert.equal(f.run(f.refs('x', '000000')).status, 0);
  f.setTip(f.commit('.drain-status/probe.json'));
  // Range starts at the previous commit, so only the heartbeat is part of this push.
  const previous = f.git('rev-parse', 'HEAD^');
  let r = f.run(f.refs('claude/status/probe', undefined, previous));
  assert.equal(r.status, 0, r.text);
  assert.match(r.text, /drain-status-only/);
  assert.equal(r.telemetry, '');
  f.setTip(f.commit('sweep-checkpoints/probe.json'));
  f.write(
    'coord.config.json',
    JSON.stringify({ sweepCheckpointPattern: '^sweep-checkpoints/.*\\.json$' }),
  );
  r = f.run(f.refs('worktree-fixture', undefined, f.git('rev-parse', 'HEAD^')), {
    SWEEP_CHECKPOINT_PUSH: '1',
  });
  assert.equal(r.status, 0, r.text);
  assert.match(r.text, /sweep-checkpoint-only/);
});
test('preflight 10 stops successfully without a telemetry verdict; 11 refuses before later rows', (t) => {
  const f = fixture(t);
  f.config([f.preflight, f.row('later')]);
  let r = f.run('');
  assert.equal(r.status, 0, r.text);
  assert.equal(r.calls, '');
  assert.equal(r.telemetry, '');
  assert.match(r.text, /sending no refs/);
  r = f.run(f.refs('master', undefined, 'f'.repeat(40)));
  assert.equal(r.status, 1, r.text);
  assert.equal(r.calls, '');
  assert.match(r.text, /BLOCKED by push-preflight/);
  assert.match(r.telemetry, /gate=push-preflight result=fail/);
  r = f.run('', {}, []);
  assert.equal(r.status, 0, r.text);
  assert.equal(r.calls, 'later\n');
});
test('missing, invalid JSON, empty and invalid tables refuse as guard-table', (t) => {
  const f = fixture(t);
  for (const text of [null, '{', '{}', '{"prePush":{"steps":[]}}', '{"prePush":{"steps":[{}]}}']) {
    if (text === null) rmSync(join(f.root, 'coord.config.json'), { force: true });
    else f.write('coord.config.json', text);
    const r = f.run();
    assert.equal(r.status, 1);
    assert.match(r.text, /BLOCKED by guard-table/);
    assert.match(r.telemetry, /gate=guard-table result=fail/);
  }
});
test('block first refusal wins; refuseOn [3] permits other nonzero codes; print always continues', (t) => {
  const f = fixture(t);
  f.config([f.row('first', 7), f.row('later')]);
  let r = f.run();
  assert.equal(r.status, 1);
  assert.equal(r.calls, 'first\n');
  assert.match(r.text, /BLOCKED by first/);
  for (const code of [0, 2, 3]) {
    f.config([
      f.row('specific', code, { refuseOn: [3] }),
      f.row('printed', 7, { mode: 'print' }),
      f.row('later'),
    ]);
    r = f.run();
    assert.equal(r.status, code === 3 ? 1 : 0, r.text);
    assert.equal(r.calls, code === 3 ? 'specific\n' : 'specific\nprinted\nlater\n');
    if (code !== 3) assert.match(r.telemetry, /gate=printed result=fail/);
  }
});
test('master/worktree, skipEnv, changed regex and range/stdin/URL argument vocabulary', (t) => {
  const f = fixture(t);
  f.config([
    f.row('master', 0, { refs: 'master' }),
    f.row('worktree', 0, { refs: 'worktree' }),
    f.row('scope', 0, { changed: '^changed\\.txt$' }),
    f.row('miss', 9, { changed: '^never/' }),
    f.row('skip', 9, { skipEnv: 'MAIN_TREE_CODE_PUSH_AUTHORIZED' }),
  ]);
  let r = f.run(undefined, { MAIN_TREE_CODE_PUSH_AUTHORIZED: '1' });
  assert.equal(r.status, 0, r.text);
  assert.equal(r.calls, 'worktree\nscope\n');
  assert.match(r.telemetry, /gate=miss result=skipped dur_s=0/);
  r = f.run(f.refs('master'), { MAIN_TREE_CODE_PUSH_AUTHORIZED: '1' });
  assert.equal(r.calls, 'master\nscope\n');
  const echo = [
    'node',
    '-e',
    "console.log(JSON.stringify({args:process.argv.slice(1),input:require('node:fs').readFileSync(0,'utf8')}))",
  ];
  f.config(
    ['ranges', 'changed-stdin', 'refs-stdin', 'none'].map((args, i) =>
      f.row('echo-' + i, 0, { argv: echo, args, remoteUrl: true }),
    ),
  );
  r = f.run();
  assert.equal(r.status, 0, r.text);
  const outputs = r.stdout
    .split('\n')
    .filter((l) => l.startsWith('{'))
    .map((l) => JSON.parse(l));
  assert.equal(outputs[0].args[0], '/tmp/local-only.git');
  assert.match(outputs[0].args[1], /^[a-f0-9]+\.\.[a-f0-9]+$/);
  assert.equal(outputs[1].input, 'changed.txt\n');
  assert.equal(outputs[2].input, f.refs());
  assert.equal(outputs[3].input, '');
});
test('telemetry preserves shell tokens and branch slash, sanitizes trigger, drops timing stdout', (t) => {
  const f = fixture(t);
  f.git('checkout', '-b', 'worktree-other/slash');
  f.config([f.row('sample')]);
  const r = f.run(undefined, { PREPUSH_TRIGGER: 'a /b' });
  assert.equal(r.status, 0, r.text);
  assert.match(
    r.telemetry,
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ branch=worktree-other\/slash gate=sample result=pass dur_s=\d+ sel=n\/a sha=[a-f0-9]{12} trigger=a__b status=ran\n$/,
  );
  assert.doesNotMatch(r.text, /timing step=/);
});
test('dossier CLI outcomes emit ordinary print telemetry and never refuse', (t) => {
  const f = fixture(t);
  const row = f.row('lint-market-dossier', 0, {
    mode: 'print',
    argv: ['node', 'scripts/project/push-steps.mjs', 'market-dossier'],
    args: 'changed-stdin',
  });
  f.config([row]);
  f.write(
    'scripts/project/push-steps.mjs',
    'process.exitCode = Number(process.env.FIXTURE_STEP_EXIT);',
  );
  let r = f.run(undefined, { FIXTURE_STEP_EXIT: '7' });
  assert.equal(r.status, 0, r.text);
  assert.match(r.telemetry, /gate=lint-market-dossier result=fail/);
  assert.equal(r.telemetry.trim().split('\n').length, 1);
  assert.equal(r.text.split('reported a problem (print-only; the push goes on)').length - 1, 1);
  r = f.run(undefined, { FIXTURE_STEP_EXIT: '0' });
  assert.equal(r.status, 0, r.text);
  assert.match(r.telemetry, /gate=lint-market-dossier result=pass/);
  assert.equal(r.telemetry.trim().split('\n').length, 1);
  assert.doesNotMatch(r.text, /reported a problem/);
});
test('legacy gate and land command sources are ignored', (t) => {
  const f = fixture(t);
  f.config([f.row('only')], {
    gates: { legacy: { prePush: true, paths: ['changed.txt'], desc: 'exit 9' } },
    land: { typecheckCommands: [{ name: 'old', command: 'exit 9', changed: '.*' }] },
  });
  const r = f.run();
  assert.equal(r.status, 0, r.text);
  assert.equal(r.calls, 'only\n');
  assert.doesNotMatch(r.telemetry, /gate=(legacy|old) /);
});

test('worktree pushes run paired tests once and never refuse on a red; master runs none', (t) => {
  const f = fixture(t);
  f.setTip(f.commit('app/example.mjs'));
  f.write(
    'app/example.test.mjs',
    "import { test } from 'node:test'; import {appendFileSync} from 'node:fs'; test('red fixture', () => { appendFileSync('test-runs', 'once\\n'); throw new Error('fixture red'); });",
  );
  f.config([f.row('pass')], {
    pushTests: {
      wallSeconds: 0,
      suites: [
        {
          name: 'fixture',
          family: 'node-test',
          roots: ['app/'],
          testPattern: '\\.test\\.mjs$',
          run: [process.execPath, '--test', '{files}'],
        },
      ],
    },
  });
  let r = f.run();
  assert.equal(r.status, 0, r.text);
  assert.match(r.text, /push tests: RED .*app\/example.test.mjs/);
  assert.equal(readFileSync(join(f.root, 'test-runs'), 'utf8'), 'once\n');
  r = f.run(f.refs('master'));
  assert.equal(r.status, 0, r.text);
  assert.doesNotMatch(r.text, /push tests: RED /);
  assert.match(r.text, /no tests this push/);
  assert.equal(readFileSync(join(f.root, 'test-runs'), 'utf8'), 'once\n');
});

test('failed pushed-range computation uses the shared merge-base fallback for guards and selects no tests', (t) => {
  const f = fixture(t);
  f.config([
    f.row('range', 0, {
      args: 'ranges',
      argv: ['node', '-e', 'console.log(process.argv.slice(1).join(" "))'],
    }),
  ]);
  const r = f.run(f.refs('worktree-fixture', undefined, 'f'.repeat(40)));
  assert.equal(r.status, 0, r.text);
  assert.match(r.text, /pushed-range computation failed/);
  assert.ok(r.stdout.includes(`${f.base}..HEAD`), r.text);
  assert.match(r.text, /no tests this push/);
});

test('detached mirror pushes run guards without a retired warning', (t) => {
  const f = fixture(t);
  f.config([f.row('sample')]);
  f.write(
    'scripts/coord/check-coordination-branch.mjs',
    'export const isMainCheckout = () => true;',
  );
  f.git('checkout', '--detach');
  let r = f.run();
  assert.equal(r.status, 0, r.text);
  assert.doesNotMatch(r.text, /DETACHED main checkout/);
  assert.equal(r.calls, 'sample\n');
  f.write(
    'scripts/coord/check-coordination-branch.mjs',
    'export const isMainCheckout = () => false;',
  );
  r = f.run();
  assert.equal(r.status, 0, r.text);
  assert.doesNotMatch(r.text, /DETACHED main checkout/);
});
