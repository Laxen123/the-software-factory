// scripts/coord/codex-transport.test.mjs (plan 5364 Finding 8)
// Justification (writing-tests.md file rules): name-pair of the NEW leaf module
// codex-transport.mjs, which the plan names. The behavioural suites for these functions stay
// in gpt-review.test.mjs (they import through gpt-review's re-exports, which this file also pins).
// plan 5588: the operator's Codex account switch never reaches this file's Codex spawns.
import { isolateCodexAccount } from '../test-helpers/codex-account-isolation.mjs';
isolateCodexAccount();
import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { makeNoRepoRoot } from '../test-helpers/no-repo-root.mjs';
import * as transport from './codex-transport.mjs';
import { loadCoordConfig, DEFAULT_CODEX_AUTH_ENV_VAR } from './coord-config.mjs';
import { isCloudSession } from './session-env.mjs';
import * as gptReview from './gpt-review.mjs';

const EXPORTED_FUNCTIONS = [
  'resolveCodexBin',
  'resolveCodexTrustRoot',
  'projectTrustState',
  'ensureCodexProjectTrust',
  'codexHookTrustArgs',
  'ensureCodexBootstrap',
  'describeExit',
  'armLivenessProbe',
  'runCodex',
  'parseTokensUsed',
];

test('the leaf exports every moved function, and gpt-review re-exports the SAME bindings', () => {
  for (const name of EXPORTED_FUNCTIONS) {
    assert.equal(typeof transport[name], 'function', `${name} missing from the leaf`);
    assert.equal(gptReview[name], transport[name], `${name} not re-exported by gpt-review`);
  }
  for (const name of ['LIVENESS_START_AFTER_S', 'LIVENESS_WINDOW_S', 'EFFORT']) {
    assert.equal(gptReview[name], transport[name], `${name} not re-exported by gpt-review`);
  }
});

test('the leaf never imports gpt-review.mjs and reaches only node: builtins and coord siblings', () => {
  const src = readFileSync(
    fileURLToPath(new URL('./codex-transport.mjs', import.meta.url)),
    'utf8',
  );
  const specs = [...src.matchAll(/^import\s[^;]*?from\s+'([^']+)'/gms)].map((m) => m[1]);
  assert.ok(specs.length > 0);
  for (const spec of specs) {
    assert.ok(
      spec.startsWith('node:') || /^\.\/[\w.-]+\.mjs$/.test(spec),
      `non-leaf import: ${spec}`,
    );
    assert.ok(!/gpt-review/.test(spec), `leaf imports gpt-review: ${spec}`);
  }
  assert.ok(!/import\s*\(/.test(src.replace(/\/\/.*$/gm, '')), 'no dynamic imports in the leaf');
});

test('codexHookTrustArgs: no secret adds nothing; the secret adds the bypass and pins approvals to never', () => {
  assert.deepEqual(transport.codexHookTrustArgs({}, undefined, 'MY_AUTH'), []);
  assert.deepEqual(transport.codexHookTrustArgs({ MY_AUTH: 'x' }, undefined, 'MY_AUTH'), [
    '--dangerously-bypass-hook-trust',
    '-c',
    'approval_policy="never"',
  ]);
});

test('ensureCodexBootstrap: no secret is a pure no-op that never calls a seam', () => {
  const boom = () => assert.fail('seam called');
  const res = transport.ensureCodexBootstrap({
    env: {},
    authEnvVar: 'MY_AUTH',
    installFn: boom,
    probeFn: boom,
    prefixFn: boom,
    trustFn: boom,
    logFn: boom,
  });
  assert.deepEqual(res, { wroteAuth: false, installed: false, wroteTrust: false });
});

test('ensureCodexBootstrap: an install that leaves codex unrunnable reports runnable:false and names the npm prefix via the injected prefixFn', () => {
  const logs = [];
  const res = transport.ensureCodexBootstrap({
    env: { MY_AUTH: 'invalid-auth', PATH: '/usr/bin' },
    platform: 'linux',
    authEnvVar: 'MY_AUTH',
    authPath: '',
    installFn: () => {},
    probeFn: () => false,
    prefixFn: () => '/fake/prefix',
    logFn: (m) => logs.push(m),
    trustFn: () => ({ wroteTrust: false }),
  });
  assert.equal(res.installed, true);
  assert.equal(res.runnable, false);
  assert.ok(
    logs.some(
      (m) => m.includes('npm global bin is /fake/prefix/bin') && m.includes('is not on PATH'),
    ),
  );
});

// plan 6578: a probe that reports the missing platform package gets a named log line and ONE repair install.
// Verbatim first line of the real wrapper's error: codex-cli 0.171.0 after `npm install --omit=optional`,
// captured 2026-11-23 in this plan's reproduction (plan 6578 E5), exit 1.
const MISSING_TEXT =
  'Error: Missing optional dependency @openai/codex-linux-x64. Reinstall Codex: npm install -g @openai/codex@latest';

function bootstrapWithProbe(probeResults) {
  const logs = [];
  const calls = { install: 0, repair: 0, probe: 0 };
  const res = transport.ensureCodexBootstrap({
    env: { MY_AUTH: 'invalid-auth', PATH: '/usr/bin' },
    platform: 'linux',
    authEnvVar: 'MY_AUTH',
    authPath: '',
    installFn: () => {
      calls.install++;
    },
    repairFn: () => {
      calls.repair++;
    },
    probeFn: () => probeResults[Math.min(calls.probe++, probeResults.length - 1)],
    prefixFn: () => '/fake/prefix',
    logFn: (m) => logs.push(m),
    trustFn: () => ({ wroteTrust: false }),
  });
  return { res, logs, calls };
}

test('ensureCodexBootstrap: a missing platform package is named in the log and repaired once, then probed again', () => {
  const { res, logs, calls } = bootstrapWithProbe([
    { ok: false, text: MISSING_TEXT },
    { ok: false, text: MISSING_TEXT },
    { ok: true, text: 'codex-cli 1.0.0' },
  ]);
  assert.equal(calls.install, 1);
  assert.equal(calls.repair, 1);
  assert.equal(calls.probe, 3);
  assert.equal(res.runnable, true);
  assert.ok(logs.some((m) => m.includes('@openai/codex-linux-x64') && m.includes('missing')));
});

test('ensureCodexBootstrap: the repair runs at most once even when codex stays broken', () => {
  const { res, calls } = bootstrapWithProbe([{ ok: false, text: MISSING_TEXT }]);
  assert.equal(calls.repair, 1);
  assert.equal(res.runnable, false);
});

test('ensureCodexBootstrap: any other probe failure runs no repair', () => {
  const { calls } = bootstrapWithProbe([{ ok: false, text: 'spawn codex ENOENT' }]);
  assert.equal(calls.install, 1);
  assert.equal(calls.repair, 0);
});

// plan 5588 (review r3): the bootstrap targets the home the spawns will use, seeds the cloud secret
// ONLY into the default home, and sets up trust in the target home in every case. Driven through the
// front door: the real account resolution (process env + a temp registry under a temp HOME), the
// real secret variable this repo's coord config names, the real trust writer. Only the codex
// availability probe is stubbed (it would spawn the CLI). A fake login of the right shape:
const FAKE_LOGIN_B64 = Buffer.from(
  JSON.stringify({
    tokens: {
      id_token: 'i'.repeat(40),
      access_token: 'a'.repeat(40),
      refresh_token: 'r'.repeat(40),
    },
  }),
).toString('base64');
const OWN_REPO = fileURLToPath(new URL('../..', import.meta.url));
// The secret variable this repo's own coord config names (the kit's default name elsewhere).
const AUTH_VAR = loadCoordConfig(OWN_REPO).codexAuthEnvVar;

function withProcessEnv(vars, fn) {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

// No env, authEnvVar, authPath or trustFn is passed: the secret name comes from this repo's own
// coord.config.json and every path from the resolved home, exactly as gpt-review/sol-run call it.
function bootstrapFromProcess() {
  return transport.ensureCodexBootstrap({
    trustAnchor: OWN_REPO,
    probeFn: () => true,
    logFn: () => {},
  });
}

test('ensureCodexBootstrap: a SELECTED account keeps its own login; trust goes to its home', () => {
  const f = accountFixture();
  try {
    const workAuth = join(f.folders.work, 'auth.json');
    const defaultAuth = join(f.folders.main, 'auth.json');
    writeFileSync(workAuth, 'torn — the work login, must survive');
    writeFileSync(defaultAuth, 'torn — the default login, not this run’s target');
    const res = withProcessEnv(
      {
        HOME: f.home,
        USERPROFILE: f.home,
        CODEX_ACCOUNT: 'work',
        CODEX_HOME: undefined,
        [AUTH_VAR]: FAKE_LOGIN_B64,
      },
      bootstrapFromProcess,
    );
    assert.equal(res.codexHome, f.folders.work);
    assert.equal(res.seededAuth, false);
    assert.equal(res.wroteAuth, false);
    assert.equal(readFileSync(workAuth, 'utf8'), 'torn — the work login, must survive');
    assert.equal(
      readFileSync(defaultAuth, 'utf8'),
      'torn — the default login, not this run’s target',
    );
    assert.equal(res.wroteTrust, true, 'the selected home still gets project trust');
    assert.match(
      readFileSync(join(f.folders.work, 'config.toml'), 'utf8'),
      /trust_level = "trusted"/,
    );
  } finally {
    f.cleanup();
  }
});

test('ensureCodexBootstrap: an explicit non-default CODEX_HOME keeps its own login; trust goes there', () => {
  const f = accountFixture();
  const other = join(f.home, 'launcher-home');
  try {
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, 'auth.json'), 'torn — the launcher login');
    const res = withProcessEnv(
      {
        HOME: f.home,
        USERPROFILE: f.home,
        CODEX_ACCOUNT: '',
        CODEX_HOME: other,
        [AUTH_VAR]: FAKE_LOGIN_B64,
      },
      bootstrapFromProcess,
    );
    assert.equal(res.seededAuth, false);
    assert.equal(readFileSync(join(other, 'auth.json'), 'utf8'), 'torn — the launcher login');
    assert.match(readFileSync(join(other, 'config.toml'), 'utf8'), /trust_level = "trusted"/);
  } finally {
    f.cleanup();
  }
});

test('ensureCodexBootstrap: with no switch the DEFAULT home is seeded and trusted, as before', () => {
  const f = accountFixture();
  try {
    const defaultAuth = join(f.folders.main, 'auth.json');
    writeFileSync(defaultAuth, 'torn — repaired from the secret');
    const res = withProcessEnv(
      {
        HOME: f.home,
        USERPROFILE: f.home,
        CODEX_ACCOUNT: '',
        CODEX_HOME: undefined,
        [AUTH_VAR]: FAKE_LOGIN_B64,
      },
      bootstrapFromProcess,
    );
    assert.equal(res.codexHome, f.folders.main);
    assert.equal(res.seededAuth, true);
    assert.equal(res.wroteAuth, true);
    assert.equal(readFileSync(defaultAuth).toString('base64'), FAKE_LOGIN_B64);
    assert.match(
      readFileSync(join(f.folders.main, 'config.toml'), 'utf8'),
      /trust_level = "trusted"/,
    );
  } finally {
    f.cleanup();
  }
});

// Review r4: the default-home check is by real identity, so an alias of ~/.codex (a symlink or a
// Windows junction, or a literal `~` form) is still the default home and is seeded.
test('ensureCodexBootstrap: an alias of the default home is still the default home', (t) => {
  const f = accountFixture();
  try {
    const alias = join(f.home, 'codex-alias');
    try {
      symlinkSync(f.folders.main, alias, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (e) {
      t.skip(`this OS refused a directory link (${e.code || e.message})`);
      return;
    }
    for (const codexHome of [alias, '~/.codex']) {
      const defaultAuth = join(f.folders.main, 'auth.json');
      writeFileSync(defaultAuth, 'torn — repaired from the secret');
      const res = withProcessEnv(
        {
          HOME: f.home,
          USERPROFILE: f.home,
          CODEX_ACCOUNT: '',
          CODEX_HOME: codexHome,
          [AUTH_VAR]: FAKE_LOGIN_B64,
        },
        bootstrapFromProcess,
      );
      assert.equal(res.seededAuth, true, `${codexHome} reads as the default home`);
      assert.equal(readFileSync(defaultAuth).toString('base64'), FAKE_LOGIN_B64, codexHome);
    }
  } finally {
    f.cleanup();
  }
});

test('ensureCodexBootstrap: an unusable switch names no target, so nothing is written', () => {
  const f = accountFixture();
  try {
    const res = withProcessEnv(
      {
        HOME: f.home,
        USERPROFILE: f.home,
        CODEX_ACCOUNT: 'no-such-account',
        CODEX_HOME: undefined,
        [AUTH_VAR]: FAKE_LOGIN_B64,
      },
      bootstrapFromProcess,
    );
    assert.equal(res.skipped, 'account-error');
    assert.equal(existsSync(join(f.folders.main, 'config.toml')), false, 'no trust written');
    assert.equal(existsSync(join(f.folders.work, 'config.toml')), false, 'no trust written');
  } finally {
    f.cleanup();
  }
});

test('describeExit renders a signal death honestly', () => {
  assert.equal(transport.describeExit(null), 'null — killed by signal');
  assert.equal(transport.describeExit(3), '3');
});

// ─── plan 5588: the CODEX_ACCOUNT resolver ──────────────────────────────────
// Every case builds its own registry under a temp home and passes `registryPath`, so nothing
// here reads the operator's real `~/.codex/accounts.json` or any real login.
function accountFixture({ signedIn = ['work'], registry } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'codex-account-'));
  const folders = { main: join(home, '.codex'), work: join(home, '.codex-work') };
  for (const [name, folder] of Object.entries(folders)) {
    mkdirSync(folder, { recursive: true });
    if (signedIn.includes(name)) writeFileSync(join(folder, 'auth.json'), '{}');
  }
  const registryPath = join(home, '.codex', 'accounts.json');
  writeFileSync(
    registryPath,
    registry ?? JSON.stringify({ version: 2, primaryAccount: 'main', accounts: folders }),
  );
  return {
    home,
    folders,
    registryPath,
    cleanup: () => rmSync(home, { recursive: true, force: true }),
  };
}

test('resolveCodexCloudAccount: the configured home wins with every local selector present', (t) => {
  const f = accountFixture({ signedIn: ['main', 'work'] });
  t.after(f.cleanup);
  const envPath = join(f.home, 'switch.env');
  writeFileSync(envPath, 'CODEX_ACCOUNT=work\n');
  const saved = { ...process.env };
  t.after(() => {
    for (const key of ['CODEX_ACCOUNT', 'CODEX_HOME', 'CODEX_ACCOUNT_ENV_FILE']) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
  process.env.CODEX_ACCOUNT = 'work';
  process.env.CODEX_HOME = f.folders.work;
  process.env.CODEX_ACCOUNT_ENV_FILE = envPath;
  const readFile = (path) => {
    assert.equal(path, f.registryPath);
    return JSON.stringify({ accounts: { home: f.folders.main, work: f.folders.work } });
  };
  assert.deepEqual(
    transport.resolveCodexCloudAccount({
      config: { codexCloudAccount: 'home' },
      registryPath: f.registryPath,
      readFile,
    }),
    {
      account: 'home',
      home: f.folders.main,
      source: 'cloud-config',
      args: ['-c', 'cli_auth_credentials_store="file"'],
    },
  );
});

test('resolveCodexCloudAccount: absent setting skips lookup, invalid registry selections name the setting', (t) => {
  const f = accountFixture();
  t.after(f.cleanup);
  const options = { registryPath: f.registryPath, readFile: (path) => readFileSync(path, 'utf8') };
  assert.equal(
    transport.resolveCodexCloudAccount({
      ...options,
      config: { codexCloudAccount: null },
      readFile: () => assert.fail('no registry lookup without a configured account'),
    }),
    null,
  );
  for (const [name, registryPath, reason] of [
    ['missing', f.registryPath, /unknown Codex account/],
    ['work', join(f.home, 'missing.json'), /could not be read/],
    ['main', f.registryPath, /auth\.json does not exist/],
  ]) {
    assert.throws(
      () =>
        transport.resolveCodexCloudAccount({
          ...options,
          registryPath,
          config: { codexCloudAccount: name },
        }),
      (error) =>
        error instanceof transport.CodexAccountError &&
        /codexCloudAccount/.test(error.message) &&
        /coord\.config\.json/.test(error.message) &&
        reason.test(error.message),
    );
  }
});

test('resolveCodexAccount: unset copies the env and leaves argv unchanged', () => {
  const env = { PATH: '/bin' };
  const res = transport.resolveCodexAccount({
    env,
    fileEnv: {},
    registryPath: '/nonexistent/accounts.json',
  });
  assert.deepEqual(res.env, env);
  assert.notEqual(res.env, env);
  assert.deepEqual(res.args, []);
  assert.equal(res.source, 'unset');
  assert.equal(transport.describeCodexAccount(res), 'codex account: default');
  // An empty value is unset too, and never touches the registry.
  const empty = transport.resolveCodexAccount({
    env: { CODEX_ACCOUNT: '  ' },
    registryPath: '/nonexistent/accounts.json',
  });
  assert.equal(empty.source, 'unset');
});

test('resolveCodexAccount: a known, signed-in name sets CODEX_HOME and the file credential store', () => {
  const f = accountFixture();
  try {
    const env = { PATH: '/bin', CODEX_ACCOUNT: 'work' };
    const res = transport.resolveCodexAccount({ env, registryPath: f.registryPath });
    assert.equal(res.account, 'work');
    assert.equal(res.home, f.folders.work);
    assert.equal(res.env.CODEX_HOME, f.folders.work);
    assert.equal(res.env.PATH, '/bin');
    assert.equal(env.CODEX_HOME, undefined, 'the caller env is not mutated');
    assert.deepEqual(res.args, ['-c', 'cli_auth_credentials_store="file"']);
    assert.equal(transport.describeCodexAccount(res), `codex account: work (${f.folders.work})`);
  } finally {
    f.cleanup();
  }
});

test('resolveCodexAccount: an unknown name fails loudly and names the known accounts', () => {
  const f = accountFixture();
  try {
    assert.throws(
      () =>
        transport.resolveCodexAccount({
          env: { CODEX_ACCOUNT: 'wrok' },
          registryPath: f.registryPath,
        }),
      (e) =>
        e instanceof transport.CodexAccountError &&
        /unknown Codex account "wrok"/.test(e.message) &&
        /main, work/.test(e.message),
    );
  } finally {
    f.cleanup();
  }
});

test('resolveCodexAccount: a folder without auth.json is "not signed in", never a fallback', () => {
  const f = accountFixture({ signedIn: [] });
  try {
    assert.throws(
      () =>
        transport.resolveCodexAccount({
          env: { CODEX_ACCOUNT: 'work' },
          registryPath: f.registryPath,
        }),
      (e) => e instanceof transport.CodexAccountError && /not signed in/.test(e.message),
    );
  } finally {
    f.cleanup();
  }
});

test('resolveCodexAccount: a missing or malformed registry fails loudly and names the file', () => {
  const missing = join(tmpdir(), `codex-account-missing-${process.pid}`, 'accounts.json');
  assert.throws(
    () => transport.resolveCodexAccount({ env: { CODEX_ACCOUNT: 'work' }, registryPath: missing }),
    (e) => e instanceof transport.CodexAccountError && e.message.includes(missing),
  );
  const f = accountFixture({ registry: '{"version":2}' });
  try {
    assert.throws(
      () =>
        transport.resolveCodexAccount({
          env: { CODEX_ACCOUNT: 'work' },
          registryPath: f.registryPath,
        }),
      (e) => e instanceof transport.CodexAccountError && /no "accounts" map/.test(e.message),
    );
  } finally {
    f.cleanup();
  }
});

test('resolveCodexAccount: an explicit CODEX_HOME wins and is left untouched', () => {
  const env = { CODEX_HOME: '/launcher/home', CODEX_ACCOUNT: 'work' };
  const res = transport.resolveCodexAccount({ env, registryPath: '/nonexistent/accounts.json' });
  assert.deepEqual(res.env, env);
  assert.deepEqual(res.args, []);
  assert.equal(res.source, 'codex-home');
  assert.equal(res.home, '/launcher/home');
  assert.equal(
    transport.describeCodexAccount(res),
    'codex account: CODEX_HOME=/launcher/home (set in the environment, so it wins); CODEX_ACCOUNT=work ignored',
  );
});

test('resolveCodexAccount: the process env beats the env file, even when it is empty', () => {
  const f = accountFixture({ signedIn: ['work', 'main'] });
  try {
    const fromFile = transport.resolveCodexAccount({
      env: {},
      fileEnv: { CODEX_ACCOUNT: 'work' },
      registryPath: f.registryPath,
    });
    assert.equal(fromFile.account, 'work');
    assert.equal(fromFile.source, 'env-file');
    const processWins = transport.resolveCodexAccount({
      env: { CODEX_ACCOUNT: 'main' },
      fileEnv: { CODEX_ACCOUNT: 'work' },
      registryPath: f.registryPath,
    });
    assert.equal(processWins.account, 'main');
    assert.equal(processWins.source, 'process-env');
    const emptyWins = transport.resolveCodexAccount({
      env: { CODEX_ACCOUNT: '' },
      fileEnv: { CODEX_ACCOUNT: 'work' },
      registryPath: f.registryPath,
    });
    assert.equal(emptyWins.source, 'unset', 'CODEX_ACCOUNT= forces the default for one run');
  } finally {
    f.cleanup();
  }
});

test('codexAccountEnvFilePath: none unless configured; relative paths resolve against the main checkout', () => {
  const main = resolve('/checkouts/main');
  assert.equal(
    transport.codexAccountEnvFilePath({
      config: { codexAccountEnvFile: null },
      mainCheckout: main,
      env: {},
    }),
    null,
  );
  assert.equal(
    transport.codexAccountEnvFilePath({
      config: { codexAccountEnvFile: '../local.env' },
      mainCheckout: main,
      env: {},
    }),
    resolve(main, '../local.env'),
  );
  const absolute = resolve('/elsewhere/local.env');
  assert.equal(
    transport.codexAccountEnvFilePath({
      config: { codexAccountEnvFile: absolute },
      mainCheckout: main,
      env: {},
    }),
    absolute,
  );
});

test('codexAccountEnvFilePath: CODEX_ACCOUNT_ENV_FILE names the file for one run, beating the config', () => {
  const override = resolve('/tmp-switch/switch.env');
  assert.equal(
    transport.codexAccountEnvFilePath({
      config: { codexAccountEnvFile: '../local.env' },
      mainCheckout: resolve('/checkouts/main'),
      env: { CODEX_ACCOUNT_ENV_FILE: override },
    }),
    override,
  );
});

// The production trigger, not a seam: a checkout from which git resolves no repository at all.
// No `config`/`mainCheckout` is injected, so the real loadCoordConfig and git lookup run.
test('codexAccountEnvFilePath: git cannot resolve the main checkout → loud; no file or an absolute one needs no git', () => {
  const root = makeNoRepoRoot('codex-account-nogit-');
  try {
    writeFileSync(join(root, 'coord.config.json'), '{"codexAccountEnvFile": "../.env"}');
    assert.throws(
      () => transport.codexAccountEnvFilePath({ repoRoot: root, env: {} }),
      (e) => e instanceof transport.CodexAccountError && /could not be resolved/.test(e.message),
    );
    const absolute = resolve(root, 'abs.env');
    writeFileSync(
      join(root, 'coord.config.json'),
      JSON.stringify({ codexAccountEnvFile: absolute }),
    );
    assert.equal(
      resolve(transport.codexAccountEnvFilePath({ repoRoot: root, env: {} })), // the config folds \ to /
      absolute,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  const noKey = makeNoRepoRoot('codex-account-nokey-');
  try {
    writeFileSync(join(noKey, 'coord.config.json'), '{}');
    assert.equal(transport.codexAccountEnvFilePath({ repoRoot: noKey, env: {} }), null);
  } finally {
    rmSync(noKey, { recursive: true, force: true });
  }
});

// The same production path where git DOES resolve: a fresh repository is its own main checkout.
test('codexAccountEnvFilePath: in a real repository the relative file resolves against its main checkout', () => {
  const outer = mkdtempSync(join(tmpdir(), 'codex-account-git-'));
  const repo = join(outer, 'repo');
  try {
    mkdirSync(repo);
    execFileSync('git', ['init', '-q', repo]);
    writeFileSync(join(repo, 'coord.config.json'), '{"codexAccountEnvFile": "../switch.env"}');
    assert.equal(
      transport.codexAccountEnvFilePath({ repoRoot: repo, env: {} }).toLowerCase(),
      resolve(outer, 'switch.env').toLowerCase(),
    );
  } finally {
    rmSync(outer, { recursive: true, force: true });
  }
});

// The shared vectors the Python twin (read_codex_account_file_env) runs too, so the two readers
// provably pick the same account from the same file.
test('readCodexAccountFileEnv: every shared env-file vector (the Python twin runs the same file)', () => {
  const { cases } = JSON.parse(
    readFileSync(
      fileURLToPath(new URL('./codex-account-env-file-vectors.json', import.meta.url)),
      'utf8',
    ),
  );
  assert.ok(cases.length >= 20, 'non-vacuity: the vector file carries its cases');
  const dir = mkdtempSync(join(tmpdir(), 'codex-account-vectors-'));
  try {
    for (const [i, c] of cases.entries()) {
      const path = join(dir, `${i}.env`);
      writeFileSync(path, Buffer.from(c.text, 'utf8'));
      assert.deepEqual(transport.readCodexAccountFileEnv(path), c.expect, c.name);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readCodexAccountFileEnv: only the switch line leaves the file; absent file or line is none', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-account-envfile-'));
  try {
    const withLine = join(dir, 'with.env');
    writeFileSync(withLine, 'OTHER_SECRET=abc\nCODEX_ACCOUNT=work\n');
    assert.deepEqual(transport.readCodexAccountFileEnv(withLine), { CODEX_ACCOUNT: 'work' });
    const withoutLine = join(dir, 'without.env');
    writeFileSync(withoutLine, 'OTHER_SECRET=abc\n');
    assert.deepEqual(transport.readCodexAccountFileEnv(withoutLine), {});
    assert.deepEqual(transport.readCodexAccountFileEnv(join(dir, 'absent.env')), {});
    assert.deepEqual(transport.readCodexAccountFileEnv(null), {});
    assert.throws(
      () =>
        transport.readCodexAccountFileEnv(withLine, () => {
          throw Object.assign(new Error('denied'), { code: 'EACCES' });
        }),
      (e) => e instanceof transport.CodexAccountError && /EACCES/.test(e.message),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveCodexAccount: the env file line picks the account when the process env is silent', () => {
  const f = accountFixture();
  const envFile = join(f.home, 'local.env');
  try {
    writeFileSync(envFile, 'CODEX_ACCOUNT=work\n');
    const res = transport.resolveCodexAccount({
      env: {},
      fileEnv: transport.readCodexAccountFileEnv(envFile),
      registryPath: f.registryPath,
    });
    assert.equal(res.account, 'work');
    assert.equal(res.source, 'env-file');
    assert.match(transport.describeCodexAccount(res), /^codex account: work \(/);
  } finally {
    f.cleanup();
  }
});

// The fake-codex trick gpt-review.test.mjs uses: runCodex's own first argv element is `exec`, so
// `codexBin = process.execPath` with a FILE named `exec` in the cwd runs that file under node.
function fakeCodexEcho() {
  const dir = mkdtempSync(join(tmpdir(), 'codex-account-run-'));
  writeFileSync(
    join(dir, 'exec'),
    "'use strict';\n" +
      'const args = process.argv.slice(2);\n' +
      "process.stdin.on('data', () => {});\n" +
      "process.stdin.on('end', () => {\n" +
      "  require('fs').writeFileSync(args[args.indexOf('-o') + 1],\n" +
      '    JSON.stringify({ args, home: process.env.CODEX_HOME ?? null, keys: [process.env.CODEX_API_KEY ?? null, process.env.OPENAI_API_KEY ?? null], wiki: [process.env.WIKI_RUN ?? null, process.env.WIKI_PUSH ?? null] }));\n' +
      '  process.exit(0);\n' +
      '});\n',
  );
  writeFileSync(join(dir, 'schema.json'), '{"type":"object"}');
  return dir;
}

test('runCodex: an account resolution reaches the child as CODEX_HOME plus the file-store argv', async () => {
  const dir = fakeCodexEcho();
  try {
    const call = (codexAccount) =>
      transport.runCodex({
        codexBin: process.execPath,
        model: 'fake-model',
        prompt: 'probe',
        schemaPath: join(dir, 'schema.json'),
        outFile: join(dir, 'out.json'),
        cwd: dir,
        liveness: false,
        codexAccount,
      });
    const workHome = join(dir, 'work-home');
    const picked = await call({
      account: 'work',
      home: workHome,
      source: 'process-env',
      env: transport.resolveCodexAccount({
        env: {
          ...process.env,
          CODEX_HOME: workHome,
          CODEX_API_KEY: 'fake',
          OPENAI_API_KEY: 'fake',
        },
      }).env,
      args: ['-c', 'cli_auth_credentials_store="file"'],
    });
    assert.equal(picked.error, undefined, String(picked.error));
    assert.equal(picked.data.home, workHome);
    assert.deepEqual(picked.data.keys, [null, null]);
    assert.deepEqual(picked.data.args.slice(0, 2), ['-c', 'cli_auth_credentials_store="file"']);
    const { CODEX_HOME: _drop, ...plainEnv } = process.env;
    const plain = await call({
      account: null,
      home: null,
      source: 'unset',
      env: plainEnv,
      args: [],
    });
    assert.equal(plain.error, undefined, String(plain.error));
    assert.equal(plain.data.home, null);
    assert.equal(plain.data.args[0], '-m', 'no account means argv exactly as before');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runCodex: the wiki parameter labels the child and switches the text loaders off, or removes an inherited switch (plan 6591)', async () => {
  const dir = fakeCodexEcho();
  try {
    const baseEnv = { ...process.env };
    delete baseEnv.WIKI_RUN;
    delete baseEnv.WIKI_PUSH;
    const call = (env, wiki) =>
      transport.runCodex({
        codexBin: process.execPath,
        model: 'fake-model',
        prompt: 'probe',
        schemaPath: join(dir, 'schema.json'),
        outFile: join(dir, 'out.json'),
        cwd: dir,
        liveness: false,
        codexAccount: { account: null, home: null, source: 'unset', env, args: [] },
        ...(wiki ? { wiki } : {}),
      });
    const none = await call(baseEnv);
    assert.equal(none.error, undefined, String(none.error));
    assert.deepEqual(none.data.wiki, [null, null], 'no parameter: neither key');
    const labelled = await call(baseEnv, { run: 'review:angle-A', push: true });
    assert.deepEqual(labelled.data.wiki, ['review:angle-A', null], 'label only');
    const off = await call(baseEnv, { run: 'review:reuse', push: false });
    assert.deepEqual(off.data.wiki, ['review:reuse', 'off'], 'label plus off');
    const inherited = await call(
      { ...baseEnv, WIKI_PUSH: 'off', WIKI_RUN: 'parent' },
      { run: 'review:angle-B', push: true },
    );
    assert.deepEqual(inherited.data.wiki, ['review:angle-B', null], 'inherited switch removed');
    const untouched = await call({ ...baseEnv, WIKI_PUSH: 'off' });
    assert.deepEqual(untouched.data.wiki, [null, 'off'], 'no parameter leaves the env as given');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runCodex: a bad switch is returned as an error, never thrown and never spawned', async () => {
  const saved = { account: process.env.CODEX_ACCOUNT, home: process.env.CODEX_HOME };
  process.env.CODEX_ACCOUNT = `no-such-account-${process.pid}`;
  delete process.env.CODEX_HOME;
  try {
    const res = await transport.runCodex({
      codexBin: join(tmpdir(), 'never-spawned'),
      model: 'm',
      prompt: 'p',
      schemaPath: 's',
      outFile: join(tmpdir(), `never-${process.pid}.json`),
      cwd: tmpdir(),
      liveness: false,
    });
    assert.match(res.error, /^codex account: /);
  } finally {
    if (saved.account === undefined) delete process.env.CODEX_ACCOUNT;
    else process.env.CODEX_ACCOUNT = saved.account;
    if (saved.home !== undefined) process.env.CODEX_HOME = saved.home;
  }
});

test('Codex environments never carry an AI key, no option brings one back, and the input stays as it was', () => {
  const f = accountFixture();
  try {
    const keys = Object.fromEntries(
      [
        'ANTHROPIC_API_KEY',
        'ANTHROPIC_API_KEY_HOME',
        'OPENAI_API_KEY',
        'OPENAI_API_KEY_WORK',
        'OPENAI_BATCH_API_KEY',
        'CODEX_API_KEY',
        'MUSE_API_KEY',
        'VETAPP_PAID_AI_KEY_TOKEN',
        'VETAPP_PAID_AI_KEY_RUN',
      ].map((name) => [name, 'test-key']),
    );
    for (const selection of [{}, { CODEX_HOME: '/explicit/home' }, { CODEX_ACCOUNT: 'work' }]) {
      const env = Object.freeze({
        PATH: process.env.PATH,
        ...keys,
        ...selection,
      });
      const options = { env, fileEnv: {}, registryPath: f.registryPath };
      const resolved = transport.resolveCodexAccount(options);
      for (const child of [
        resolved.env,
        transport.stripApiKeys(env),
        // The option of earlier versions does nothing now.
        transport.resolveCodexAccount({ ...options, allowApiKey: true }).env,
        transport.stripApiKeys(env, { allowApiKey: true }),
      ]) {
        assert.ok(!Object.values(child).includes('test-key'), Object.keys(child).join());
        assert.equal(child.PATH, env.PATH);
        assert.notEqual(child, env);
      }
      if (selection.CODEX_ACCOUNT) assert.equal(resolved.env.CODEX_HOME, f.folders.work);
      if (selection.CODEX_HOME) assert.equal(resolved.env.CODEX_HOME, selection.CODEX_HOME);
      for (const name of Object.keys(keys)) assert.equal(env[name], 'test-key');
    }
  } finally {
    f.cleanup();
  }
});

test('ensureCodexBootstrap: the log names the platform package the probe reported, not a fixed one', () => {
  const arm = MISSING_TEXT.replace('codex-linux-x64', 'codex-linux-arm64');
  const { logs } = bootstrapWithProbe([{ ok: false, text: arm }]);
  assert.ok(logs.some((m) => m.includes('@openai/codex-linux-arm64') && m.includes('missing')));
  assert.ok(!logs.some((m) => m.includes('@openai/codex-linux-x64')));
});

// ─── plan 9334: plain HTTPS for every Codex call on a cloud box ─────────────

const HTTPS_ARGS = [
  ['-c', 'model_provider="oai-https"'],
  ['-c', 'model_providers.oai-https.name="OpenAI"'],
  ['-c', 'model_providers.oai-https.base_url="https://chatgpt.com/backend-api/codex"'],
  ['-c', 'model_providers.oai-https.wire_api="responses"'],
  ['-c', 'model_providers.oai-https.requires_openai_auth=true'],
  ['-c', 'model_providers.oai-https.supports_websockets=false'],
].flat();
const readJson = (name) =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`./${name}`, import.meta.url)), 'utf8'));
const missing = () => Object.assign(new Error('absent'), { code: 'ENOENT' });
// One launcher's question, asked through the front door: its arguments and its printed line.
const askHttps = (options) => {
  const lines = [];
  const args = transport.codexHttpsArgs({
    authEnvVars: ['LOGIN'],
    readFile: () => {
      throw missing();
    },
    ...options,
    printFn: (line) => lines.push(line),
  });
  assert.equal(lines.length, 1);
  return { args, line: lines[0], applied: lines[0].startsWith('codex https: on ') };
};

test('codexHttpsArgs: every shared case (the Python twin runs the same file)', () => {
  const { cases } = readJson('codex-https-vectors.json');
  assert.ok(cases.length >= 30, 'non-vacuity: the vector file carries its cases');
  const [home, cwd] = [resolve('/box/home'), resolve('/box/work/repo')];
  for (const c of cases) {
    const env = { CLAUDE_CODE_REMOTE: 'true', LOGIN: 'secret-login' };
    for (const [k, v] of Object.entries(c.env ?? {})) {
      if (v === null) delete env[k];
      else env[k] = v;
    }
    const files = {
      [join(home, 'config.toml')]: c.home,
      [join(cwd, '.codex', 'config.toml')]: c.project,
    };
    const got = askHttps({
      env,
      home,
      cwd,
      callerArgs: (c.callerConfig ?? []).flatMap((setting) => ['-c', setting]),
      readFile: (path) => {
        if (files[path] == null) throw missing();
        return files[path];
      },
    });
    assert.equal(got.applied, c.reason === null, `${c.name}: ${got.line}`);
    assert.deepEqual(got.args, c.reason === null ? HTTPS_ARGS : [], c.name);
    if (c.reason !== null) assert.ok(got.line.includes(c.reason), `${c.name}: ${got.line}`);
  }
});

test('codexHttpsArgs: a caller that names a provider or profile by flag is left alone', () => {
  const decide = (callerArgs) =>
    askHttps({
      env: { CLAUDE_CODE_REMOTE: 'true', LOGIN: 'x' },
      callerArgs,
    });
  for (const args of [
    ['-p', 'work'],
    ['--profile=work'],
    ['--oss'],
    ['--local-provider', 'ollama'],
    ['--config', 'model_provider="mine"'],
    ['--config=model_provider="mine"'],
    ['-cmodel_provider="mine"'],
  ])
    assert.equal(decide(args).applied, false, args.join(' '));
  assert.equal(decide(['-m', 'model', '-c', 'approval_policy="never"', '-']).applied, true);
});

test('codexHttpsArgs: a config that exists and cannot be read leaves the call alone', () => {
  const got = askHttps({
    env: { CLAUDE_CODE_REMOTE: 'true', LOGIN: 'x' },
    readFile: () => {
      throw Object.assign(new Error('no'), { code: 'EACCES' });
    },
  });
  assert.equal(got.applied, false);
  assert.match(got.line, /could not be read \(EACCES\)/);
});

test('codexHttpsArgs: a copy of the module without its settings file still runs, without HTTPS', () => {
  const got = askHttps({
    env: { CLAUDE_CODE_REMOTE: 'true', LOGIN: 'x' },
    settingsPath: join(tmpdir(), 'no-such-codex-settings'),
  });
  assert.equal(got.applied, false);
  assert.match(got.line, /shared settings could not be read \(ENOENT\)/);
});

test('codex-https.json: the cloud markers the Python twin reads are the ones isCloudSession knows', () => {
  const { cloudMarkers, defaultLoginVariable } = readJson('codex-https.json');
  assert.equal(defaultLoginVariable, DEFAULT_CODEX_AUTH_ENV_VAR);
  assert.deepEqual(Object.keys(cloudMarkers).sort(), ['CLAUDE_CODE_REMOTE', 'VETAPP_CODEX_CLOUD']);
  for (const [name, value] of Object.entries(cloudMarkers)) {
    assert.equal(isCloudSession({ [name]: value }), true, name);
    assert.equal(isCloudSession({ [name]: 'other' }), false, name);
  }
});

test('codexHttpsArgs: one line says on or off and why, and never carries a value', () => {
  const env = { CLAUDE_CODE_REMOTE: 'true', LOGIN: 'secret-login' };
  const callerArgs = ['-c', 'openai_base_url="https://secret-host"'];
  assert.deepEqual(
    [askHttps({ env }), askHttps({ env: { LOGIN: 'x' } }), askHttps({ env, callerArgs })].map(
      ({ line }) => line,
    ),
    [
      'codex https: on (cloud session with the login secret)',
      'codex https: off (not a cloud session)',
      'codex https: off (the caller sets openai_base_url)',
    ],
  );
});

// Runs `fn` with these process variables, async, and puts the old ones back.
async function withCloudEnv(vars, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('runCodex: every home of a cloud box gets the settings once, and no call writes a config', async () => {
  const dir = fakeCodexEcho();
  writeFileSync(join(dir, 'coord.config.json'), JSON.stringify({ codexAuthEnvVar: AUTH_VAR }));
  try {
    const trusted = '[projects."/somewhere"]\ntrust_level = "trusted"\n';
    const homes = {
      fresh: { source: 'unset', args: [] },
      table: { source: 'codex-home', args: [], config: trusted },
      named: { source: 'process-env', args: ['-c', 'cli_auth_credentials_store="file"'] },
      own: { source: 'codex-home', args: [], config: 'model_provider = "mine"\n' },
    };
    const call = (name) =>
      transport.runCodex({
        codexBin: process.execPath,
        model: 'fake-model',
        prompt: 'probe',
        schemaPath: join(dir, 'schema.json'),
        outFile: join(dir, `${name}.json`),
        cwd: dir,
        liveness: false,
        codexAccount: {
          account: name === 'named' ? 'work' : null,
          home: join(dir, name),
          source: homes[name].source,
          env: process.env,
          args: homes[name].args,
        },
      });
    for (const [name, { config }] of Object.entries(homes)) {
      mkdirSync(join(dir, name));
      if (config) writeFileSync(join(dir, name, 'config.toml'), config);
    }
    await withCloudEnv({ CLAUDE_CODE_REMOTE: 'true', [AUTH_VAR]: 'fake-login' }, async () => {
      for (const name of ['fresh', 'fresh', 'table', 'named', 'own']) {
        const { data, error } = await call(name);
        assert.equal(error, undefined, String(error));
        const lead = homes[name].args.length;
        assert.deepEqual(data.args.slice(0, lead), homes[name].args, `${name}: account first`);
        const wanted = name === 'own' ? [] : HTTPS_ARGS;
        assert.deepEqual(data.args.slice(lead, data.args.indexOf('-m')), wanted, name);
        assert.ok(data.args.includes('--dangerously-bypass-hook-trust'), 'hook policy unchanged');
        assert.equal(data.args[data.args.indexOf('-s') + 1], 'read-only');
      }
    });
    for (const [name, { config }] of Object.entries(homes)) {
      assert.deepEqual(readdirSync(join(dir, name)), config ? ['config.toml'] : []);
      if (config) assert.equal(readFileSync(join(dir, name, 'config.toml'), 'utf8'), config);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
