// scripts/ensure-coord-reroute.test.mjs
// plan 1770: unit-proof the cloud coord-push reroute — the gate (no-op unless BOTH a PAT and a proxy
// origin), the anchored proxy-shape match + URL-derived github repo, the installed git config (BOTH
// the pushInsteadOf rule AND the github-scoped credential helper), the load-bearing git semantic
// (pushInsteadOf beats the cloud env's forced insteadOf), and the shared installCoordRerouteOnce
// once-per-process latch with a bounded inner retry (transient throw absorbed, then latched).
import { test } from 'node:test';
import { scrubGitRepoSelectors } from './child-env.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitIsolatedEnv } from './child-env.mjs';
import {
  ensureCoordReroute,
  installCoordRerouteOnce,
  runCli,
  describeRerouteOutcome,
  redactForOutput,
  _resetRerouteState,
  REROUTE_INSTALL_ATTEMPTS,
  githubUrlFromProxyOrigin,
  directHostUrlFromOrigin,
  PROXY_ORIGIN_RX,
  DEFAULT_GIT_PAT_ENV_VAR,
  readGitPatEnvVar,
} from './ensure-coord-reroute.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();

scrubGitRepoSelectors();

const PROXY_ORIGIN = 'http://local_proxy@127.0.0.1:54321/git/octocat/vetapp';
const GITHUB_URL = 'https://github.com/octocat/vetapp';

// One git runner with `--global` (and repo reads) pinned to an isolated global config file, so
// `--global` writes land in a temp file — never the operator's ~/.gitconfig. Trims by default; pass
// {raw:true} / {input} for the callers that need the untrimmed / stdin-fed form.
function gitCfg(globalCfg, args, { raw = false, input } = {}) {
  const out = execFileSync('git', args, {
    encoding: 'utf8',
    input,
    env: gitIsolatedEnv({ GIT_CONFIG_GLOBAL: globalCfg, GIT_CONFIG_NOSYSTEM: '1' }),
  });
  return raw ? out : out.trim();
}

// A throwaway repo + an ISOLATED global gitconfig. Returns {dir, globalCfg, cleanup}.
function makeRepo({ origin, extraGlobal } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'coord-reroute-'));
  const globalCfg = join(dir, '.gitconfig-global');
  writeFileSync(globalCfg, extraGlobal || '');
  gitCfg(globalCfg, ['init', '-q', dir]);
  if (origin) gitCfg(globalCfg, ['-C', dir, 'remote', 'add', 'origin', origin]);
  return { dir, globalCfg, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

// Inject both the environment and runner: no ambient repo selectors/config overrides, and every
// real Git call (including --global writes) stays inside this fixture's isolated configuration.
function rerouteWithGlobal(dir, globalCfg, env, forceProxyBypass = false) {
  return ensureCoordReroute(dir, {
    _env: env,
    _git: (args, { dir: repoDir } = {}) =>
      gitCfg(globalCfg, repoDir ? ['-C', repoDir, ...args] : args),
    forceProxyBypass,
  });
}

// A remote's fetch/push URL under the isolated global config — the view git uses at push time.
function remoteUrls(dir, globalCfg) {
  return {
    fetch: gitCfg(globalCfg, ['-C', dir, 'remote', 'get-url', 'origin']),
    push: gitCfg(globalCfg, ['-C', dir, 'remote', 'get-url', '--push', 'origin']),
  };
}

// All values of a git-config key (empty array when unset). NUL-delimited (`-z`) so an EMPTY value (the
// credential-context reset sentinel) is preserved, not swallowed by trim()/newline-splitting.
function globalConfigValues(globalCfg, key) {
  let out;
  try {
    out = gitCfg(globalCfg, ['config', '--global', '--get-all', '-z', key], { raw: true });
  } catch {
    return []; // exit 1 when the key is absent
  }
  if (!out) return [];
  const parts = out.split('\0');
  parts.pop(); // drop the trailing '' after the final NUL terminator
  return parts;
}

const PRESERVE_PROXY_ARGS = ['config', '--local', '--type=bool', '--get', 'coord.preserveProxy'];

for (const origin of [PROXY_ORIGIN, GITHUB_URL]) {
  for (const forceProxyBypass of [false, true]) {
    test(`preserveProxy: ${origin}, forced=${forceProxyBypass} permits only one policy read`, () => {
      const { dir, cleanup } = makeRepo({ origin });
      const calls = [];
      try {
        const result = ensureCoordReroute(dir, {
          _env: {
            GIT_PUSH_TOKEN: 'tok',
            HTTPS_PROXY: 'http://proxy.internal:8080',
            https_proxy: 'http://proxy.internal:8080',
          },
          forceProxyBypass,
          _git: (args, opts) => {
            calls.push({ args, opts });
            assert.deepEqual(args, PRESERVE_PROXY_ARGS, 'no origin lookup or config write');
            assert.deepEqual(opts, { dir });
            return 'true';
          },
        });
        assert.deepEqual(result, { applied: false, reason: 'coord.preserveProxy=true (local)' });
        assert.equal(calls.length, 1);
      } finally {
        cleanup();
      }
    });
  }
}

test('preserveProxy: no PAT still makes zero Git calls, even with forced bypass', () => {
  for (const forceProxyBypass of [false, true]) {
    const result = ensureCoordReroute(undefined, {
      _env: {},
      forceProxyBypass,
      _git: () => assert.fail('PAT gate must precede even the policy lookup'),
    });
    assert.equal(result.applied, false);
    assert.match(result.reason, /unset/);
  }
});

for (const policy of ['false', 'missing']) {
  for (const origin of [PROXY_ORIGIN, GITHUB_URL]) {
    test(`preserveProxy: ${policy} retains legacy writes for ${origin}`, () => {
      const { dir, cleanup } = makeRepo();
      const calls = [];
      try {
        const result = ensureCoordReroute(dir, {
          _env: { GIT_PUSH_TOKEN: 'tok', HTTPS_PROXY: 'http://proxy.internal:8080' },
          _git: (args, opts) => {
            calls.push(args);
            if (calls.length === 1) {
              assert.deepEqual(args, PRESERVE_PROXY_ARGS);
              assert.deepEqual(opts, { dir });
              if (policy === 'missing') throw Object.assign(new Error('key absent'), { status: 1 });
              return 'false';
            }
            if (calls.length === 2) {
              assert.deepEqual(args, ['config', '--get', 'remote.origin.url']);
              assert.deepEqual(opts, { dir });
              return origin;
            }
            assert.equal(args[1], '--global');
            return '';
          },
        });
        assert.equal(result.applied, true);
        assert.equal(result.mode, origin === PROXY_ORIGIN ? 'proxy-reroute' : 'proxy-bypass');
        assert.equal(calls.length, 5);
        assert.deepEqual(calls[4], [
          'config',
          '--global',
          '--replace-all',
          origin === PROXY_ORIGIN ? `url.${GITHUB_URL}.pushInsteadOf` : GITHUB_PROXY_KEY,
          origin === PROXY_ORIGIN ? origin : '',
        ]);
      } finally {
        cleanup();
      }
    });
  }
}

for (const [label, properties] of [
  ['invalid boolean', { status: 128 }],
  ['unreadable config', { status: 128 }],
  ['other config failure', { status: 2 }],
  ['spawn failure', { status: null, code: 'ENOENT' }],
  ['signal termination', { status: null, signal: 'SIGTERM' }],
]) {
  test(`preserveProxy: ${label} throws unchanged before mutation, then exhausts the installer bound`, () => {
    const failure = Object.assign(new Error(label), properties);
    let reads = 0;
    const ensure = (dir) =>
      ensureCoordReroute(dir, {
        _env: { GIT_PUSH_TOKEN: 'tok' },
        forceProxyBypass: true,
        _git: (args) => {
          assert.deepEqual(
            args,
            PRESERVE_PROXY_ARGS,
            'failure must prevent origin reads and writes',
          );
          reads++;
          throw failure;
        },
      });
    const { dir, cleanup } = makeRepo();
    try {
      assert.throws(
        () => ensure(dir),
        (error) => error === failure,
      );
      reads = 0;
      _resetRerouteState();
      const logs = [];
      const opts = { _ensure: ensure, _sleep: () => {}, log: (m) => logs.push(m) };
      installCoordRerouteOnce(dir, opts);
      installCoordRerouteOnce(dir, opts);
      assert.equal(reads, REROUTE_INSTALL_ATTEMPTS);
      assert.equal(logs.length, 1);
      assert.match(logs[0], /failed after 3 attempts/);
      assert.ok(logs[0].endsWith(label));
    } finally {
      _resetRerouteState();
      cleanup();
    }
  });
}

test('preserveProxy: a retried policy read can succeed as a definitive no-op and latch', () => {
  const { dir, cleanup } = makeRepo();
  let reads = 0;
  const ensure = (repoDir) =>
    ensureCoordReroute(repoDir, {
      _env: { GIT_PUSH_TOKEN: 'tok' },
      _git: (args) => {
        assert.deepEqual(args, PRESERVE_PROXY_ARGS);
        if (++reads === 1) throw Object.assign(new Error('unreadable config'), { status: 128 });
        return 'true';
      },
    });
  try {
    _resetRerouteState();
    const opts = {
      _ensure: ensure,
      _sleep: () => {},
      log: () => assert.fail('no-op must be quiet'),
    };
    assert.equal(installCoordRerouteOnce(dir, opts).applied, false);
    installCoordRerouteOnce(dir, opts);
    assert.equal(reads, 2);
  } finally {
    _resetRerouteState();
    cleanup();
  }
});

test('preserveProxy: a global-only true policy is ignored by the real local lookup', () => {
  const { dir, globalCfg, cleanup } = makeRepo({
    origin: PROXY_ORIGIN,
    extraGlobal: '[coord]\n\tpreserveProxy = true\n',
  });
  try {
    const result = rerouteWithGlobal(dir, globalCfg, { GIT_PUSH_TOKEN: 'tok' });
    assert.equal(result.applied, true);
    assert.equal(result.mode, 'proxy-reroute');
    assert.equal(remoteUrls(dir, globalCfg).push, GITHUB_URL);
  } finally {
    cleanup();
  }
});

test('githubUrlFromProxyOrigin: derives owner/repo, anchors local_proxy userinfo, tolerates path shape', () => {
  assert.equal(githubUrlFromProxyOrigin(PROXY_ORIGIN), GITHUB_URL);
  assert.equal(
    githubUrlFromProxyOrigin('http://local_proxy@127.0.0.1:9/git/octocat/tandapp'),
    'https://github.com/octocat/tandapp',
    'derives the SIBLING repo, not a hardcoded vetapp',
  );
  // owner/repo are the two segments after the `/git/` mount; trailing segments are tolerated.
  assert.equal(
    githubUrlFromProxyOrigin('http://local_proxy@h/git/octocat/vetapp/extra'),
    GITHUB_URL,
  );
  // A SHORT path missing the repo must return null (a safe no-op), NOT mis-derive `git/<owner>`.
  assert.equal(githubUrlFromProxyOrigin('http://local_proxy@h/git/octocat'), null);
  // No `/git/` mount at all → null (never silently reroute to a wrong repo).
  assert.equal(githubUrlFromProxyOrigin('http://local_proxy@h/octocat/vetapp'), null);
  // A host or user that merely CONTAINS 'local_proxy' must NOT match (the substring-match bug).
  assert.equal(githubUrlFromProxyOrigin('https://mirror-of-local_proxy.example.com/git/a/b'), null);
  assert.equal(githubUrlFromProxyOrigin('http://local_proxy2@host/git/a/b'), null);
  assert.equal(githubUrlFromProxyOrigin('https://github.com/octocat/vetapp'), null);
  assert.ok(!PROXY_ORIGIN_RX.test('https://mirror-of-local_proxy.example.com/git/a/b'));
  assert.ok(PROXY_ORIGIN_RX.test(PROXY_ORIGIN));
});

test('ensureCoordReroute: no-op when GIT_PUSH_TOKEN is unset (the local-machine case)', () => {
  const { dir, globalCfg, cleanup } = makeRepo({ origin: PROXY_ORIGIN });
  try {
    const r = ensureCoordReroute(dir, { _env: {} });
    assert.equal(r.applied, false);
    assert.equal(remoteUrls(dir, globalCfg).push, PROXY_ORIGIN); // nothing written
    assert.deepEqual(globalConfigValues(globalCfg, 'credential.https://github.com.helper'), []);
  } finally {
    cleanup();
  }
});

test('ensureCoordReroute: no-op when origin is NOT the local proxy (ordinary github/CI origin)', () => {
  const { dir, globalCfg, cleanup } = makeRepo({ origin: GITHUB_URL });
  try {
    const r = rerouteWithGlobal(dir, globalCfg, { GIT_PUSH_TOKEN: 'tok' });
    assert.equal(r.applied, false);
    assert.match(r.reason, /not the local proxy/);
    assert.equal(remoteUrls(dir, globalCfg).push, GITHUB_URL); // untouched
  } finally {
    cleanup();
  }
});

test('ensureCoordReroute: a git failure reading origin THROWS (retriable), not a latchable no-op', () => {
  // With a PAT set but no origin, `git config --get remote.origin.url` exits non-zero → throw, so the
  // caller retries rather than mis-latching a transient .git/config failure as a definitive no-op.
  const { dir, globalCfg, cleanup } = makeRepo({ origin: null });
  try {
    assert.throws(() => rerouteWithGlobal(dir, globalCfg, { GIT_PUSH_TOKEN: 'tok' }));
  } finally {
    cleanup();
  }
});

test('ensureCoordReroute: installs the reroute on a proxied cloud checkout: PUSH → github, FETCH → proxy', () => {
  const { dir, globalCfg, cleanup } = makeRepo({ origin: PROXY_ORIGIN });
  try {
    const r = rerouteWithGlobal(dir, globalCfg, { GIT_PUSH_TOKEN: 'tok' });
    assert.equal(r.applied, true);
    assert.equal(r.origin, PROXY_ORIGIN);
    assert.equal(r.githubUrl, GITHUB_URL);
    const { fetch, push } = remoteUrls(dir, globalCfg);
    assert.equal(push, GITHUB_URL, 'push must resolve to github');
    assert.equal(fetch, PROXY_ORIGIN, 'fetch must stay on the proxy');
  } finally {
    cleanup();
  }
});

test('ensureCoordReroute: installs the github-SCOPED credential helper, not a global wipe', () => {
  // A pre-existing ambient global credential.helper must SURVIVE — the reroute scopes its change to
  // the github.com credential context, never deletes the helper the cloud env uses for the proxy.
  const { dir, globalCfg, cleanup } = makeRepo({
    origin: PROXY_ORIGIN,
    extraGlobal: '[credential]\n\thelper = manager\n',
  });
  try {
    assert.equal(rerouteWithGlobal(dir, globalCfg, { GIT_PUSH_TOKEN: 'tok' }).applied, true);
    assert.deepEqual(
      globalConfigValues(globalCfg, 'credential.helper'),
      ['manager'],
      'ambient survives',
    );
    const scoped = globalConfigValues(globalCfg, 'credential.https://github.com.helper');
    assert.equal(scoped.length, 2, 'empty reset + our helper');
    assert.equal(scoped[0], '');
    assert.match(scoped[1], /password=\$GIT_PUSH_TOKEN/);
    assert.doesNotMatch(scoped[1], /manager/);
  } finally {
    cleanup();
  }
});

test('credential fill for github.com resolves to OUR PAT, overriding an ambient generic helper', () => {
  // The strongest proof the reroute actually AUTHENTICATES: with a benign ambient generic
  // credential.helper installed (returning a WRONG password), a real `git credential fill` for
  // github.com must still return OUR x-access-token / $GIT_PUSH_TOKEN — the github-context empty reset
  // makes ours the only helper github sees. (Ambient is a harmless inline shell fn, never GCM.)
  const { dir, globalCfg, cleanup } = makeRepo({ origin: PROXY_ORIGIN });
  try {
    gitCfg(globalCfg, [
      'config',
      '--global',
      'credential.helper',
      '!f() { echo username=ambient; echo password=WRONG; }; f',
    ]);
    assert.equal(rerouteWithGlobal(dir, globalCfg, { GIT_PUSH_TOKEN: 'SECRET123' }).applied, true);
    const filled = execFileSync('git', ['-C', dir, 'credential', 'fill'], {
      input: 'protocol=https\nhost=github.com\n\n',
      encoding: 'utf8',
      env: gitIsolatedEnv({
        GIT_CONFIG_GLOBAL: globalCfg,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_PUSH_TOKEN: 'SECRET123',
      }),
    });
    assert.match(filled, /username=x-access-token/);
    assert.match(filled, /password=SECRET123/);
    assert.doesNotMatch(
      filled,
      /WRONG|ambient/,
      'the ambient wrong helper must NOT win for github',
    );
  } finally {
    cleanup();
  }
});

test('ensureCoordReroute: pushInsteadOf BEATS the cloud env forced insteadOf (github→proxy)', () => {
  // Reproduce the cloud shape: origin is the proxy AND a global insteadOf rewrites github→proxy.
  const extraGlobal = `[url "${PROXY_ORIGIN}"]\n\tinsteadOf = ${GITHUB_URL}\n`;
  const { dir, globalCfg, cleanup } = makeRepo({ origin: PROXY_ORIGIN, extraGlobal });
  try {
    assert.equal(rerouteWithGlobal(dir, globalCfg, { GIT_PUSH_TOKEN: 'tok' }).applied, true);
    const { fetch, push } = remoteUrls(dir, globalCfg);
    assert.equal(push, GITHUB_URL, 'pushInsteadOf must beat insteadOf for push');
    assert.equal(fetch, PROXY_ORIGIN, 'fetch stays on the proxy');
  } finally {
    cleanup();
  }
});

test('ensureCoordReroute: idempotent — a second install accumulates neither config value', () => {
  const { dir, globalCfg, cleanup } = makeRepo({ origin: PROXY_ORIGIN });
  try {
    rerouteWithGlobal(dir, globalCfg, { GIT_PUSH_TOKEN: 'tok' });
    rerouteWithGlobal(dir, globalCfg, { GIT_PUSH_TOKEN: 'tok' });
    assert.deepEqual(globalConfigValues(globalCfg, `url.${GITHUB_URL}.pushInsteadOf`), [
      PROXY_ORIGIN,
    ]);
    assert.equal(globalConfigValues(globalCfg, 'credential.https://github.com.helper').length, 2);
    assert.equal(remoteUrls(dir, globalCfg).push, GITHUB_URL);
  } finally {
    cleanup();
  }
});

// ── plan 2863: the FULL-egress branch (direct-https origin BEHIND a transparent $HTTPS_PROXY) ───────
// The second cloud shape. Origin is already the github URL, so the pushInsteadOf reroute above is a
// definitive no-op — but the transparent egress proxy still 403s the coord refs, and it REPLACES the
// Authorization header so no credential-side fix can reach it. The fix is a host-scoped proxy-unset.
const GITHUB_PROXY_KEY = 'http.https://github.com.proxy';

test('directHostUrlFromOrigin: derives the host from a direct https origin, rejects every other shape', () => {
  assert.equal(directHostUrlFromOrigin(GITHUB_URL), 'https://github.com');
  assert.equal(
    directHostUrlFromOrigin('https://git.example.com/team/sibling'),
    'https://git.example.com',
    'derives the SIBLING host, never a hardcoded github',
  );
  assert.equal(
    directHostUrlFromOrigin('https://github.com:8443/octocat/vetapp'),
    'https://github.com:8443',
    'an explicit port is part of the host',
  );
  // The local-proxy shape must fall to the OTHER branch — userinfo disqualifies it here.
  assert.equal(directHostUrlFromOrigin(PROXY_ORIGIN), null);
  // Userinfo-shaped URL fixture, not an e-mail address — the scrub gate's email shape matches
  // the userinfo@host substring on its own.
  assert.equal(directHostUrlFromOrigin('https://user@github.com/a/b'), null); // personal-data-ok: fixture URL, not an email
  // Non-https and unparseable origins are not this shape.
  assert.equal(directHostUrlFromOrigin('git@github.com:octocat/vetapp.git'), null);
  assert.equal(directHostUrlFromOrigin('http://github.com/a/b'), null);
  assert.equal(directHostUrlFromOrigin('not a url'), null);
});

test('ensureCoordReroute: FULL-egress fingerprint installs helper + host-scoped proxy-unset', () => {
  const { dir, globalCfg, cleanup } = makeRepo({ origin: GITHUB_URL });
  try {
    const r = rerouteWithGlobal(dir, globalCfg, {
      GIT_PUSH_TOKEN: 'tok',
      HTTPS_PROXY: 'http://proxy.internal:8080',
    });
    assert.equal(r.applied, true);
    assert.equal(r.mode, 'proxy-bypass');
    assert.equal(r.hostUrl, 'https://github.com');
    // The empty value IS git's documented "disable proxying" sentinel for this host.
    assert.deepEqual(globalConfigValues(globalCfg, GITHUB_PROXY_KEY), ['']);
    const scoped = globalConfigValues(globalCfg, 'credential.https://github.com.helper');
    assert.equal(scoped.length, 2, 'empty reset + our helper');
    assert.match(scoped[1], /password=\$GIT_PUSH_TOKEN/);
    // No pushInsteadOf in this mode — the origin is ALREADY the right URL.
    assert.deepEqual(globalConfigValues(globalCfg, `url.${GITHUB_URL}.pushInsteadOf`), []);
    assert.equal(remoteUrls(dir, globalCfg).push, GITHUB_URL, 'origin URL untouched');
  } finally {
    cleanup();
  }
});

test('ensureCoordReroute: lowercase https_proxy fingerprints too', () => {
  const { dir, globalCfg, cleanup } = makeRepo({ origin: GITHUB_URL });
  try {
    const r = rerouteWithGlobal(dir, globalCfg, {
      GIT_PUSH_TOKEN: 'tok',
      https_proxy: 'http://proxy.internal:8080',
    });
    assert.equal(r.applied, true);
    assert.equal(r.mode, 'proxy-bypass');
  } finally {
    cleanup();
  }
});

test('ensureCoordReroute: a direct origin with NO proxy env stays a no-op (ordinary CI / trusted lane)', () => {
  // The guard that keeps an unconditional proxy-unset from ever mutating a non-proxied environment's
  // global git config: the PAT alone is not the fingerprint, $HTTPS_PROXY must be there too.
  const { dir, globalCfg, cleanup } = makeRepo({ origin: GITHUB_URL });
  try {
    const r = rerouteWithGlobal(dir, globalCfg, { GIT_PUSH_TOKEN: 'tok' });
    assert.equal(r.applied, false);
    assert.match(r.reason, /not the local proxy/);
    assert.deepEqual(globalConfigValues(globalCfg, GITHUB_PROXY_KEY), [], 'nothing written');
    assert.deepEqual(globalConfigValues(globalCfg, 'credential.https://github.com.helper'), []);
  } finally {
    cleanup();
  }
});

test('ensureCoordReroute: an empty HTTPS_PROXY value is "unset", not a fingerprint', () => {
  const { dir, globalCfg, cleanup } = makeRepo({ origin: GITHUB_URL });
  try {
    const r = rerouteWithGlobal(dir, globalCfg, { GIT_PUSH_TOKEN: 'tok', HTTPS_PROXY: '' });
    assert.equal(r.applied, false);
    assert.deepEqual(globalConfigValues(globalCfg, GITHUB_PROXY_KEY), []);
  } finally {
    cleanup();
  }
});

test('ensureCoordReroute: the two cloud branches are MUTUALLY EXCLUSIVE (proxy origin wins)', () => {
  // A local-proxy origin with $HTTPS_PROXY also set must still take the plan-1770 reroute and must NOT
  // write a proxy-unset — the trusted lane's working push path stays byte-for-byte what it was.
  const { dir, globalCfg, cleanup } = makeRepo({ origin: PROXY_ORIGIN });
  try {
    const r = rerouteWithGlobal(dir, globalCfg, {
      GIT_PUSH_TOKEN: 'tok',
      HTTPS_PROXY: 'http://proxy.internal:8080',
    });
    assert.equal(r.applied, true);
    assert.equal(r.mode, 'proxy-reroute', 'the proxy-origin branch wins');
    assert.equal(r.githubUrl, GITHUB_URL);
    assert.deepEqual(globalConfigValues(globalCfg, GITHUB_PROXY_KEY), [], 'no proxy-unset written');
    assert.equal(remoteUrls(dir, globalCfg).push, GITHUB_URL);
  } finally {
    cleanup();
  }
});

test('ensureCoordReroute: the FULL-egress branch is idempotent — no value accumulates', () => {
  const { dir, globalCfg, cleanup } = makeRepo({ origin: GITHUB_URL });
  const env = { GIT_PUSH_TOKEN: 'tok', HTTPS_PROXY: 'http://proxy.internal:8080' };
  try {
    rerouteWithGlobal(dir, globalCfg, env);
    rerouteWithGlobal(dir, globalCfg, env);
    assert.deepEqual(globalConfigValues(globalCfg, GITHUB_PROXY_KEY), ['']);
    assert.equal(globalConfigValues(globalCfg, 'credential.https://github.com.helper').length, 2);
  } finally {
    cleanup();
  }
});

test('installCoordRerouteOnce: logs the BYPASS wording for a proxy-bypass install', () => {
  _resetRerouteState();
  const logs = [];
  installCoordRerouteOnce('/x', {
    _ensure: () => ({
      applied: true,
      mode: 'proxy-bypass',
      origin: GITHUB_URL,
      hostUrl: 'https://github.com',
    }),
    log: (m) => logs.push(m),
    _sleep: () => {},
  });
  assert.equal(logs.length, 1);
  assert.match(logs[0], /proxy bypass installed/);
  assert.match(logs[0], /https:\/\/github\.com/);
});

// ── installCoordRerouteOnce: once-per-process latch + bounded inner retry ────────────────────────────
const noSleep = () => {}; // skip the real backoff in the retry tests

test('installCoordRerouteOnce: latches on an applied install — runs ensure exactly once', () => {
  _resetRerouteState();
  let calls = 0;
  const _ensure = () => {
    calls++;
    return { applied: true, origin: PROXY_ORIGIN, githubUrl: GITHUB_URL };
  };
  const logs = [];
  const st = installCoordRerouteOnce('/x', { _ensure, log: (m) => logs.push(m), _sleep: noSleep });
  installCoordRerouteOnce('/x', { _ensure, log: (m) => logs.push(m), _sleep: noSleep });
  assert.equal(calls, 1, 'a successful install latches — never re-run');
  assert.equal(st.done, true);
  assert.equal(st.applied, true);
  assert.equal(logs.filter((m) => /reroute installed/.test(m)).length, 1);
});

test('installCoordRerouteOnce: latches on a definitive no-op (unset PAT) — runs ensure exactly once', () => {
  _resetRerouteState();
  let calls = 0;
  const _ensure = () => {
    calls++;
    return { applied: false, reason: 'GIT_PUSH_TOKEN unset' };
  };
  const st = installCoordRerouteOnce('/x', { _ensure, log: () => {}, _sleep: noSleep });
  installCoordRerouteOnce('/x', { _ensure, log: () => {}, _sleep: noSleep });
  assert.equal(calls, 1, 'a stable no-op latches too, and does NOT waste inner retries');
  assert.equal(st.applied, false);
});

test('installCoordRerouteOnce: a transient throw is absorbed by the inner retry, then latched', () => {
  _resetRerouteState();
  let calls = 0;
  const _ensure = () => {
    calls++;
    if (calls === 1) throw new Error('transient config lock'); // clears on the retry
    return { applied: true, origin: PROXY_ORIGIN, githubUrl: GITHUB_URL };
  };
  const st = installCoordRerouteOnce('/x', { _ensure, log: () => {}, _sleep: noSleep });
  assert.equal(calls, 2, 'inner retry rode out the blip within the single episode');
  assert.equal(st.applied, true);
  installCoordRerouteOnce('/x', { _ensure, log: () => {}, _sleep: noSleep });
  assert.equal(calls, 2, 'latched — no re-probe on the next push');
});

test('installCoordRerouteOnce: a PERSISTENT failure exhausts the bound ONCE, then never re-probes', () => {
  _resetRerouteState();
  let calls = 0;
  const _ensure = () => {
    calls++;
    throw new Error('read-only HOME');
  };
  const logs = [];
  installCoordRerouteOnce('/x', { _ensure, log: (m) => logs.push(m), _sleep: noSleep });
  // Subsequent pushes must NOT re-spawn — the episode latched even though it failed.
  for (let i = 0; i < 5; i++)
    installCoordRerouteOnce('/x', { _ensure, log: (m) => logs.push(m), _sleep: noSleep });
  assert.equal(
    calls,
    REROUTE_INSTALL_ATTEMPTS,
    'exactly the inner-retry bound, never per-push after',
  );
  assert.equal(logs.length, 1, 'logged exactly once');
  assert.match(logs[0], /failed after 3 attempts/);
});

test('installCoordRerouteOnce: returns a SNAPSHOT, not the live mutable state', () => {
  _resetRerouteState();
  const captured = installCoordRerouteOnce('/x', {
    _ensure: () => ({ applied: true, origin: PROXY_ORIGIN, githubUrl: GITHUB_URL }),
    log: () => {},
    _sleep: noSleep,
  });
  captured.done = false; // mutating the returned copy must NOT affect the module latch
  const st2 = installCoordRerouteOnce('/x', {
    _ensure: () => assert.fail('must not re-run — the module stayed latched'),
    log: () => {},
    _sleep: noSleep,
  });
  assert.equal(st2.done, true);
});

test('installCoordRerouteOnce: never throws even when ensure throws (must not block the push)', () => {
  _resetRerouteState();
  assert.doesNotThrow(() =>
    installCoordRerouteOnce('/x', {
      _ensure: () => {
        throw new Error('boom');
      },
      log: () => {},
      _sleep: noSleep,
    }),
  );
});

// --- plan 2863 review round 1: narrow the FULL-egress fingerprint ------------------------------

test('ensureCoordReroute: a host already exempted by NO_PROXY is NOT bypassed', () => {
  // Review finding: "any direct HTTPS origin + any proxy env" was too broad a licence to mutate
  // global git config. If the host is already exempt there is no proxy in its path to bypass, so
  // writing a config entry for it is pure collateral.
  const { dir, globalCfg, cleanup } = makeRepo({ origin: GITHUB_URL });
  try {
    const r = rerouteWithGlobal(dir, globalCfg, {
      GIT_PUSH_TOKEN: 'tok',
      HTTPS_PROXY: 'http://proxy.internal:8080',
      NO_PROXY: 'github.com,example.org',
    });
    assert.equal(r.applied, false);
    assert.deepEqual(globalConfigValues(globalCfg, GITHUB_PROXY_KEY), [], 'nothing written');
    assert.deepEqual(globalConfigValues(globalCfg, 'credential.https://github.com.helper'), []);
  } finally {
    cleanup();
  }
});

test('ensureCoordReroute: NO_PROXY matches parent domains and honours a lone wildcard', () => {
  for (const noProxy of ['.github.com', 'GITHUB.COM', '*']) {
    const { dir, globalCfg, cleanup } = makeRepo({ origin: GITHUB_URL });
    try {
      const r = rerouteWithGlobal(dir, globalCfg, {
        GIT_PUSH_TOKEN: 'tok',
        https_proxy: 'http://p:8080',
        no_proxy: noProxy,
      });
      assert.equal(r.applied, false, `NO_PROXY=${noProxy} must exempt the host`);
    } finally {
      cleanup();
    }
  }
});

test('ensureCoordReroute: an UNRELATED NO_PROXY entry does not block the bypass', () => {
  const { dir, globalCfg, cleanup } = makeRepo({ origin: GITHUB_URL });
  try {
    const r = rerouteWithGlobal(dir, globalCfg, {
      GIT_PUSH_TOKEN: 'tok',
      HTTPS_PROXY: 'http://proxy.internal:8080',
      NO_PROXY: 'localhost,127.0.0.1,.internal',
    });
    assert.equal(r.applied, true);
    assert.equal(r.mode, 'proxy-bypass');
    // A substring trap: `hub.com` must NOT be read as covering `github.com`.
    assert.deepEqual(globalConfigValues(globalCfg, GITHUB_PROXY_KEY), ['']);
  } finally {
    cleanup();
  }
});

test('ensureCoordReroute: NO_PROXY suffix matching is dot-anchored, not substring', () => {
  const { dir, globalCfg, cleanup } = makeRepo({ origin: GITHUB_URL });
  try {
    const r = rerouteWithGlobal(dir, globalCfg, {
      GIT_PUSH_TOKEN: 'tok',
      HTTPS_PROXY: 'http://p:8080',
      NO_PROXY: 'hub.com',
    });
    assert.equal(r.applied, true, '`hub.com` must not exempt `github.com`');
  } finally {
    cleanup();
  }
});

// ── plan 4394: forced proxy bypass + the CLI entry the drain bodies run ──────────────────────────────
// The drain bodies used to have the model paste `git config --global …` lines by hand; a CLI cloud
// session's auto-mode classifier denied that block. They now run this module as ONE allow-listed
// command, so these pin what that command does and, above all, what it never prints.

function forcedWithGlobal(dir, globalCfg, env) {
  return rerouteWithGlobal(dir, globalCfg, env, true);
}

test('plan 4394: forceProxyBypass on a proxy origin adds the github proxy-unset on top of the reroute', () => {
  const { dir, globalCfg, cleanup } = makeRepo({ origin: PROXY_ORIGIN });
  try {
    const r = forcedWithGlobal(dir, globalCfg, { GIT_PUSH_TOKEN: 'tok' });
    assert.equal(r.applied, true);
    assert.equal(r.mode, 'proxy-reroute');
    assert.equal(r.proxyBypass, true);
    assert.equal(r.hostUrl, 'https://github.com');
    assert.deepEqual(globalConfigValues(globalCfg, GITHUB_PROXY_KEY), ['']);
    assert.equal(remoteUrls(dir, globalCfg).push, GITHUB_URL, 'the reroute is still installed');
    // Idempotent: a second forced run accumulates nothing.
    forcedWithGlobal(dir, globalCfg, { GIT_PUSH_TOKEN: 'tok' });
    assert.deepEqual(globalConfigValues(globalCfg, GITHUB_PROXY_KEY), ['']);
  } finally {
    cleanup();
  }
});

test('plan 4394: forceProxyBypass on a direct origin bypasses even with NO proxy env', () => {
  const { dir, globalCfg, cleanup } = makeRepo({ origin: GITHUB_URL });
  try {
    const r = forcedWithGlobal(dir, globalCfg, { GIT_PUSH_TOKEN: 'tok' });
    assert.equal(r.applied, true);
    assert.equal(r.mode, 'proxy-bypass');
    assert.deepEqual(globalConfigValues(globalCfg, GITHUB_PROXY_KEY), ['']);
  } finally {
    cleanup();
  }
});

test('plan 4394: forceProxyBypass is still a no-op without the PAT (writes nothing)', () => {
  const { dir, globalCfg, cleanup } = makeRepo({ origin: PROXY_ORIGIN });
  try {
    const r = forcedWithGlobal(dir, globalCfg, {});
    assert.equal(r.applied, false);
    assert.deepEqual(globalConfigValues(globalCfg, GITHUB_PROXY_KEY), []);
  } finally {
    cleanup();
  }
});

test('plan 4394: without the flag, a proxy origin gets NO proxy-unset (the default is unchanged)', () => {
  const { dir, globalCfg, cleanup } = makeRepo({ origin: PROXY_ORIGIN });
  try {
    const r = rerouteWithGlobal(dir, globalCfg, { GIT_PUSH_TOKEN: 'tok' });
    assert.equal(r.proxyBypass, undefined);
    assert.deepEqual(globalConfigValues(globalCfg, GITHUB_PROXY_KEY), []);
  } finally {
    cleanup();
  }
});

// runCli with injected collaborators: one line per branch, exit codes, no credential in the output.
function cli({ argv = [], env = {}, ensure, sleep = () => {} } = {}) {
  const out = [];
  const err = [];
  const calls = [];
  const code = runCli({
    argv,
    env,
    repoRoot: join(tmpdir(), 'no-such-repo-root-4394'), // no coord.config.json: default GIT_PUSH_TOKEN
    _ensure: (d, opts) => {
      calls.push({ d, opts });
      return ensure(d, opts);
    },
    _sleep: sleep,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
  });
  return { code, out, err, calls };
}

test('runCli: reroute branch prints one line naming it and exits 0', () => {
  const r = cli({
    env: { GIT_PUSH_TOKEN: 'ghp_SECRETVALUE123' },
    ensure: () => ({
      applied: true,
      mode: 'proxy-reroute',
      origin: PROXY_ORIGIN,
      githubUrl: GITHUB_URL,
    }),
  });
  assert.equal(r.code, 0);
  assert.equal(r.out.length, 1);
  assert.deepEqual(r.err, []);
  assert.match(r.out[0], /^\[ensure-coord-reroute\] reroute installed: /);
  assert.match(r.out[0], /https:\/\/github\.com\/octocat\/vetapp/);
  assert.match(r.out[0], /\$GIT_PUSH_TOKEN/, 'names the variable, never its value');
  assert.doesNotMatch(r.out[0], /SECRETVALUE/);
  assert.equal(r.calls[0].opts.forceProxyBypass, false);
});

test('runCli: proxy-bypass branch prints the bypass wording', () => {
  const r = cli({
    env: { GIT_PUSH_TOKEN: 'ghp_TESTTOKEN' },
    ensure: () => ({
      applied: true,
      mode: 'proxy-bypass',
      origin: GITHUB_URL,
      hostUrl: 'https://github.com',
    }),
  });
  assert.equal(r.code, 0);
  assert.match(
    r.out[0],
    /proxy bypass installed: pushes to https:\/\/github\.com skip \$HTTPS_PROXY/,
  );
});

test('runCli: --proxy-bypass is passed through and the forced bypass is named', () => {
  const r = cli({
    argv: ['--proxy-bypass'],
    env: { GIT_PUSH_TOKEN: 'ghp_TESTTOKEN' },
    ensure: () => ({
      applied: true,
      mode: 'proxy-reroute',
      origin: PROXY_ORIGIN,
      githubUrl: GITHUB_URL,
      hostUrl: 'https://github.com',
      proxyBypass: true,
    }),
  });
  assert.equal(r.code, 0);
  assert.equal(r.calls[0].opts.forceProxyBypass, true);
  assert.match(
    r.out[0],
    /reroute installed: .*; proxy bypass installed for https:\/\/github\.com$/,
  );
});

test('runCli: a definitive no-op exits 0 and says why, masking URL userinfo', () => {
  const r = cli({
    env: { GIT_PUSH_TOKEN: 'ghp_TESTTOKEN' },
    ensure: () => ({
      applied: false,
      reason: 'origin is not the local proxy (https://someone:hunter2@example.com/o/r)',
    }),
  });
  assert.equal(r.code, 0);
  assert.match(r.out[0], /^\[ensure-coord-reroute\] no-op: origin is not the local proxy/);
  assert.doesNotMatch(r.out[0], /hunter2|someone/);
  assert.match(r.out[0], /https:\/\/\*\*\*@example\.com/);
});

test('runCli: a failed install retries the bound, exits 1 with one stderr line, token scrubbed', () => {
  let n = 0;
  const r = cli({
    env: { GIT_PUSH_TOKEN: 'ghp_LEAKME' },
    ensure: () => {
      n++;
      throw new Error('Command failed: git config\nerror: could not lock config (ghp_LEAKME)');
    },
  });
  assert.equal(r.code, 1);
  assert.equal(n, REROUTE_INSTALL_ATTEMPTS);
  assert.deepEqual(r.out, []);
  assert.equal(r.err.length, 1);
  assert.match(
    r.err[0],
    /install FAILED after 3 attempts: Command failed: git config error: could not lock/,
  );
  assert.doesNotMatch(r.err[0], /LEAKME/);
});

test('runCli: an unknown argument exits 2 without installing anything', () => {
  const r = cli({ argv: ['--force'], ensure: () => assert.fail('must not install') });
  assert.equal(r.code, 2);
  assert.match(r.err[0], /unknown argument/);
});

test('describeRerouteOutcome / redactForOutput: pure helpers', () => {
  assert.equal(
    describeRerouteOutcome({ applied: false, reason: 'X unset' }, 'X'),
    'no-op: X unset',
  );
  assert.equal(redactForOutput('a\n  b', ''), 'a b');
  assert.equal(
    redactForOutput('http://local_proxy@127.0.0.1:1/git/o/r', ''),
    'http://***@127.0.0.1:1/git/o/r',
  );
});

// End to end: the real `node scripts/coord/ensure-coord-reroute.mjs` in a throwaway repo, with an
// ISOLATED global config and an env built explicitly (never the ambient PAT or proxy vars: a cloud
// sandbox exports both, so each is deleted unless the case sets it).
const MODULE_PATH = fileURLToPath(new URL('./ensure-coord-reroute.mjs', import.meta.url));
// The host project's own configured PAT var is read from its coord.config.json rather than named
// here, so this test carries no project-specific variable name and still strips whatever a cloud
// sandbox of THIS checkout exports.
const HOST_REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const AMBIENT_KEYS = [
  ...new Set([DEFAULT_GIT_PAT_ENV_VAR, readGitPatEnvVar(HOST_REPO_ROOT)]),
  'HTTPS_PROXY',
  'https_proxy',
  'NO_PROXY',
  'no_proxy',
];

function runModule(cwd, globalCfg, extraEnv, args = []) {
  const env = gitIsolatedEnv({ GIT_CONFIG_GLOBAL: globalCfg, GIT_CONFIG_NOSYSTEM: '1' });
  for (const k of AMBIENT_KEYS) delete env[k];
  Object.assign(env, extraEnv);
  return spawnSync(process.execPath, [MODULE_PATH, ...args], { cwd, env, encoding: 'utf8' });
}

test('CLI end to end: local preserveProxy defeats forced bypass with byte-identical global config', () => {
  for (const origin of [PROXY_ORIGIN, GITHUB_URL]) {
    const { dir, globalCfg, cleanup } = makeRepo({
      origin,
      extraGlobal: '[credential]\n\thelper = manager\n',
    });
    try {
      gitCfg(globalCfg, ['-C', dir, 'config', '--local', 'coord.preserveProxy', 'true']);
      const globalBefore = readFileSync(globalCfg);
      const localBefore = readFileSync(join(dir, '.git', 'config'));
      const res = runModule(
        dir,
        globalCfg,
        {
          GIT_PUSH_TOKEN: 'tok',
          HTTPS_PROXY: 'http://proxy.internal:8080',
          https_proxy: 'http://proxy.internal:8080',
        },
        ['--proxy-bypass'],
      );
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stderr, '');
      assert.equal(
        res.stdout.trim(),
        '[ensure-coord-reroute] no-op: coord.preserveProxy=true (local)',
      );
      assert.deepEqual(readFileSync(globalCfg), globalBefore);
      assert.deepEqual(readFileSync(join(dir, '.git', 'config')), localBefore);
      assert.deepEqual(remoteUrls(dir, globalCfg), { fetch: origin, push: origin });
    } finally {
      cleanup();
    }
  }
});

test('CLI end to end: installs the reroute from a subdirectory of the repo, one line, exit 0', () => {
  const { dir, globalCfg, cleanup } = makeRepo({ origin: PROXY_ORIGIN });
  try {
    const sub = join(dir, 'nested');
    mkdirSync(sub);
    const res = runModule(sub, globalCfg, { GIT_PUSH_TOKEN: 'ghp_E2ESECRET' });
    assert.equal(res.status, 0, res.stderr);
    const lines = res.stdout.trim().split('\n');
    assert.equal(lines.length, 1);
    assert.match(lines[0], /reroute installed/);
    assert.doesNotMatch(res.stdout + res.stderr, /E2ESECRET/);
    assert.equal(remoteUrls(dir, globalCfg).push, GITHUB_URL);
  } finally {
    cleanup();
  }
});

test('CLI end to end: no PAT is a no-op, exit 0, nothing written', () => {
  const { dir, globalCfg, cleanup } = makeRepo({ origin: PROXY_ORIGIN });
  try {
    const res = runModule(dir, globalCfg, {});
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /no-op: GIT_PUSH_TOKEN unset/);
    assert.deepEqual(globalConfigValues(globalCfg, `url.${GITHUB_URL}.pushInsteadOf`), []);
  } finally {
    cleanup();
  }
});

test('CLI end to end: --proxy-bypass writes the proxy-unset too', () => {
  const { dir, globalCfg, cleanup } = makeRepo({ origin: PROXY_ORIGIN });
  try {
    const res = runModule(dir, globalCfg, { GIT_PUSH_TOKEN: 'tok' }, ['--proxy-bypass']);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /proxy bypass installed for https:\/\/github\.com/);
    assert.deepEqual(globalConfigValues(globalCfg, GITHUB_PROXY_KEY), ['']);
  } finally {
    cleanup();
  }
});
