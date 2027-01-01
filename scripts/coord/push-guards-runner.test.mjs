import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';
import { GIT_REPO_SELECTOR_VARS, scrubGitRepoSelectors } from './child-env.mjs';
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
      // plan 6991 S9: a test spawn of the CLI never pays a PowerShell start for the CPU cap join.
      env: { ...env, VETAPP_CPU_CAP: '0', ...overrides },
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

// Plan 9532: a finding printed far up in a long push was passed over, so the push ends by naming it.
const lastLine = (r) => r.stdout.trimEnd().split('\n').at(-1);
const found = /print checks? found something/;

test('plan 9532: the last line of a push names every print check that found something', (t) => {
  const f = fixture(t);
  const print = { mode: 'print' };
  f.config([
    f.row('lint-a', 1, print),
    f.row('lint-ok', 0, print),
    f.row('guard'),
    f.row('lint-b', 2, print),
  ]);
  let r = f.run();
  assert.equal(r.status, 0, r.text);
  assert.match(lastLine(r), /2 print checks found something: lint-a, lint-b\./);
  assert.equal(r.text.match(/reported a problem \(print-only/g).length, 2);
  f.config([f.row('lint-a', 1, print)]);
  r = f.run(f.refs('master'));
  assert.equal(r.status, 0, r.text);
  assert.match(lastLine(r), /1 print check found something: lint-a\./);
});

test('plan 9532: the line comes after the push tests', (t) => {
  const f = fixture(t);
  f.setTip(f.commit('app/example.mjs'));
  f.write('app/example.test.mjs', "import { test } from 'node:test'; test('ok', () => {});");
  f.config([f.row('lint-a', 1, { mode: 'print' })], {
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
  const r = f.run();
  assert.equal(r.status, 0, r.text);
  assert.match(r.text, /push tests: /);
  assert.match(lastLine(r), found);
});

test('plan 9532: no such line on a clean push, a check that could not start, or a refused push', (t) => {
  const f = fixture(t);
  f.config([f.row('lint-ok', 0, { mode: 'print' }), f.row('guard')]);
  let r = f.run();
  assert.equal(r.status, 0, r.text);
  assert.doesNotMatch(r.text, found);
  f.config([f.row('gone', 0, { mode: 'print', argv: ['no-such-program-9532'] })]);
  r = f.run();
  assert.equal(r.status, 0, r.text);
  assert.doesNotMatch(r.text, found);
  f.config([f.row('lint-a', 1, { mode: 'print' }), f.row('guard', 1)]);
  r = f.run();
  assert.equal(r.status, 1, r.text);
  assert.doesNotMatch(r.text, found);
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

// plan 5899: the runner spawns every step through spawnWithTreeKill (in-process, seams injected).
async function runInProcess(f, opts) {
  const { main } = await import(pathToFileURL(cli).href + `?t=${Math.random()}`);
  const cwd = process.cwd();
  process.chdir(f.root);
  const lines = [];
  const log = console.log;
  console.log = (...a) => lines.push(a.join(' '));
  try {
    const code = await main(['scratch', '/tmp/local-only.git'], {
      stdin: f.refs(),
      env: { ...cleanGitEnv() },
      ...opts,
    });
    return { code, text: lines.join('\n') };
  } finally {
    console.log = log;
    process.chdir(cwd);
  }
}
test('plan 7150: every step gets push metadata without git repo selectors', async (t) => {
  const f = fixture(t);
  f.config([f.row('worktree-step', 0, { refs: 'worktree' }), f.row('any-step')]);
  const seen = [];
  const { EventEmitter } = await import('node:events');
  const r = await runInProcess(f, {
    env: {
      ...cleanGitEnv(),
      GIT_DIR: join(f.root, '.git'),
      GIT_WORK_TREE: f.root,
      GIT_INDEX_FILE: join(f.root, 'no-such-index'),
      GIT_PREFIX: '',
    },
    _spawn: (_file, _args, opts) => {
      seen.push({ ...opts.env });
      const child = new EventEmitter();
      child.stdin = { on() {}, end() {} };
      child.pid = 1;
      queueMicrotask(() => child.emit('close', 0, null));
      return child;
    },
  });
  assert.equal(r.code, 0, r.text);
  assert.equal(seen.length, 2);
  for (const env of seen) {
    const selectors = Object.keys(env).filter((key) =>
      GIT_REPO_SELECTOR_VARS.includes(key.toUpperCase()),
    );
    assert.deepEqual(selectors, [], 'step environment contains git repo selectors');
    assert.equal(typeof env.PUSH_REFS_FILE, 'string');
    assert.ok(env.PUSH_REFS_FILE);
    assert.equal(env.COORD_DRIFT_BRANCH, 'worktree-fixture');
  }
});
test('plan 7150: a linked-worktree hook step finds the same git top from a subfolder', (t) => {
  const f = fixture(t);
  const linked = join(f.root, 'linked');
  const remote = join(f.root, 'remote.git');
  const hooks = join(f.root, 'hooks');
  f.git('worktree', 'add', '-b', 'linked', linked, f.base);
  f.write('linked/sub/x.txt', 'linked worktree change');
  f.git('-C', linked, 'add', 'sub/x.txt');
  f.git('-C', linked, 'commit', '-m', 'add sub/x.txt');
  const step = [
    "const { execFileSync } = require('node:child_process');",
    "const top = (cwd) => execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' }).trim();",
    "const rootTop = top('.');",
    "const subTop = top('sub');",
    "console.log('root top: ' + rootTop);",
    "console.log('subfolder top: ' + subTop);",
    'process.exitCode = rootTop === subTop ? 0 : 3;',
  ].join(' ');
  const row = f.row('check-git-top', 0, { argv: ['node', '-e', step], refuseOn: [3] });
  f.write('linked/coord.config.json', JSON.stringify({ prePush: { steps: [row] } }));
  f.git('init', '--bare', remote);
  mkdirSync(hooks);
  writeFileSync(
    join(hooks, 'pre-push'),
    `#!/bin/sh\nexec node "${cli.replaceAll('\\', '/')}" "$@"\n`,
    {
      mode: 0o755,
    },
  );
  f.git('config', 'core.hooksPath', hooks);
  const expectedTop = f.git('-C', linked, 'rev-parse', '--show-toplevel');
  const r = spawnSync(
    'git',
    ['-C', linked, 'push', '--dry-run', remote, 'HEAD:refs/heads/fixture-linked'],
    {
      env: { ...cleanGitEnv(), VETAPP_CPU_CAP: '0' },
      encoding: 'utf8',
      // The linked-worktree test took 0.4 s in plan 7150's red run. Allow 30 s on slower hosts.
      timeout: 30_000,
    },
  );
  assert.ifError(r.error);
  const output = r.stdout + r.stderr;
  assert.equal(r.status, 0, output);
  const lines = output.split(/\r?\n/);
  assert.ok(lines.includes(`root top: ${expectedTop}`), output);
  assert.ok(lines.includes(`subfolder top: ${expectedTop}`), output);
  assert.doesNotMatch(output, /BLOCKED by/);
});
test('a pnpm-led row resolves through resolvePnpm on a fake win32 platform', async (t) => {
  const f = fixture(t);
  f.config([f.preflight, f.row('tsc-fake', 1, { mode: 'print', argv: ['pnpm', '--filter', 'x'] })]);
  const seen = [];
  const { EventEmitter } = await import('node:events');
  const fakeSpawn = (file, args) => {
    seen.push([file, ...args]);
    const c = new EventEmitter();
    c.stdin = { on() {}, end() {} };
    c.pid = 1;
    queueMicrotask(() => c.emit('close', 0, null));
    return c;
  };
  const r = await runInProcess(f, { platform: 'win32', _spawn: fakeSpawn });
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(seen, [['pnpm', '--filter', 'x']]);
});
test('a print row that cannot start prints "could not start", is not a finding and counts as not run', (t) => {
  const f = fixture(t);
  f.config([
    f.preflight,
    f.row('ghost', 0, { mode: 'print', argv: ['definitely-not-a-real-binary-5899'] }),
    f.row('later', 0, { mode: 'print' }),
  ]);
  const r = f.run();
  assert.equal(r.status, 0, r.text);
  assert.match(r.text, /pre-push: ghost could not start: ENOENT/);
  assert.doesNotMatch(r.text, /ghost reported a problem/);
  assert.match(r.telemetry, /gate=ghost result=skipped/);
  assert.equal(r.calls, 'later\n');
});
test('a block row that cannot start still refuses (fail-closed, as before)', (t) => {
  const f = fixture(t);
  f.config([f.preflight, f.row('ghost', 0, { argv: ['definitely-not-a-real-binary-5899'] })]);
  const r = f.run();
  assert.equal(r.status, 1, r.text);
  assert.match(r.text, /BLOCKED by ghost/);
});
test('plan 6991: only a push sending a commit to a worktree-* ref joins the shared CPU cap', async () => {
  const { pushesWorktreeBranch } = await import(pathToFileURL(cli).href);
  const { parseRefLines } = await import(diff);
  const sha = 'a'.repeat(40);
  const line = (ref, local = sha) => `refs/heads/l ${local} refs/heads/${ref} ${'b'.repeat(40)}\n`;
  for (const [stdin, expected] of [
    [line('worktree-x'), true],
    [line('worktree-x') + line('master'), true],
    [line('master'), false],
    [line('coord/plans'), false],
    [line('worktree-x', '0'.repeat(40)), false],
    ['', false],
  ])
    assert.equal(pushesWorktreeBranch(parseRefLines(stdin)), expected, stdin);
});
test('plan 6991: main joins once on a worktree push, never on a master push, and before anything else', async (t) => {
  const f = fixture(t);
  f.config([f.row('printed', 0, { mode: 'print' })]);
  const { EventEmitter } = await import('node:events');
  const fakeSpawn = () => {
    const c = new EventEmitter();
    c.stdin = { on() {}, end() {} };
    c.pid = 1;
    queueMicrotask(() => c.emit('close', 0, null));
    return c;
  };
  for (const [stdin, expected] of [
    [f.refs(), 1],
    [f.refs('master'), 0],
  ]) {
    let joins = 0;
    await runInProcess(f, {
      stdin,
      _spawn: fakeSpawn,
      _joinCap: () => {
        joins += 1;
        return false;
      },
    });
    assert.equal(joins, expected, stdin);
  }
  // The join is the first act: a join that throws stops main before its first git call or step.
  await assert.rejects(
    runInProcess(f, {
      _spawn: () => assert.fail('no step may start before the join'),
      _joinCap: () => {
        throw new Error('join-first');
      },
    }),
    /join-first/,
  );
});
test('a recovery branch name alone skips no guard and selects no tests', (t) => {
  const f = fixture(t);
  f.config([f.row('guard')]);
  const r = f.run(f.refs('wip/9206-Infra-one/generation'));
  assert.equal(r.status, 0, r.text);
  assert.equal(r.calls, 'guard\n');
  assert.match(r.text, /no tests this push/);
  f.config([f.row('guard', 1)]);
  assert.equal(f.run(f.refs('wip/9206-Infra-one/generation')).status, 1);
});
