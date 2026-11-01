// New test file: the name-pair of the new module scripts/coord/trust-cloud-workspace.mjs (plan 4273).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  globalConfigPath,
  trustKey,
  isTrusted,
  withTrust,
  readConfig,
  main,
} from './trust-cloud-workspace.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();

const REPO = '/home/user/vetapp';

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'trust-ws-'));
  return {
    dir,
    cfg: join(dir, '.claude.json'),
    done: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function run(argv) {
  const out = [];
  const code = main(argv, {
    env: {},
    cwd: tmpdir(),
    log: (m) => out.push(m),
    err: (m) => out.push(m),
  });
  return { code, out: out.join('\n') };
}

test('globalConfigPath: CLAUDE_CONFIG_DIR wins, else the home dir', () => {
  const cfg = resolve('/cfg'); // drive-qualified on Windows, /cfg on POSIX
  const home = resolve('/root');
  assert.equal(
    globalConfigPath({ env: { CLAUDE_CONFIG_DIR: cfg }, home }),
    join(cfg, '.claude.json'),
  );
  assert.equal(globalConfigPath({ env: {}, home }), join(home, '.claude.json'));
});

test('trustKey: forward slashes on win32, POSIX paths unchanged', () => {
  // platform-assert-ok: the platform is injected; only the separator rule is under test
  assert.equal(trustKey('/home/user/vetapp', { platform: 'linux' }), '/home/user/vetapp');
  assert.doesNotMatch(trustKey(tmpdir(), { platform: 'win32' }), /\\/);
});

test('withTrust sets the flag and preserves every other field', () => {
  const before = {
    oauthAccount: { x: 1 },
    projects: { [REPO]: { allowedTools: ['a'] }, '/other': { hasTrustDialogAccepted: true } },
  };
  const { config, changed } = withTrust(before, REPO);
  assert.equal(changed, true);
  assert.deepEqual(config.oauthAccount, { x: 1 });
  assert.deepEqual(config.projects[REPO], { allowedTools: ['a'], hasTrustDialogAccepted: true });
  assert.deepEqual(config.projects['/other'], { hasTrustDialogAccepted: true });
  assert.equal(before.projects[REPO].hasTrustDialogAccepted, undefined, 'input not mutated');
});

test('withTrust is a no-op when already trusted, and handles an empty config', () => {
  const trusted = { projects: { [REPO]: { hasTrustDialogAccepted: true } } };
  assert.equal(withTrust(trusted, REPO).changed, false);
  const { config } = withTrust({}, REPO);
  assert.equal(isTrusted(config, REPO), true);
});

test('isTrusted requires literal true', () => {
  assert.equal(isTrusted({ projects: { [REPO]: { hasTrustDialogAccepted: 'yes' } } }, REPO), false);
  assert.equal(isTrusted(undefined, REPO), false);
});

test('readConfig: missing and blank files read as empty; a non-object throws', () => {
  const s = scratch();
  try {
    assert.deepEqual(readConfig(s.cfg), {});
    writeFileSync(s.cfg, '  \n');
    assert.deepEqual(readConfig(s.cfg), {});
    writeFileSync(s.cfg, '[1]');
    assert.throws(() => readConfig(s.cfg));
  } finally {
    s.done();
  }
});

test('CLI: writes the entry, keeps other keys, is idempotent, and --check reports it', () => {
  const s = scratch();
  try {
    writeFileSync(s.cfg, JSON.stringify({ userID: 'u', projects: { '/x': { a: 1 } } }));
    assert.equal(run(['--check', '--repo', REPO, '--config', s.cfg]).code, 1);
    const first = run(['--repo', REPO, '--config', s.cfg]);
    assert.equal(first.code, 0);
    assert.match(first.out, /trusted/);
    const saved = JSON.parse(readFileSync(s.cfg, 'utf8'));
    assert.equal(saved.userID, 'u');
    assert.deepEqual(saved.projects['/x'], { a: 1 });
    // --repo is resolved, so compare against what the tool keyed on
    assert.equal(
      Object.values(saved.projects).filter((p) => p.hasTrustDialogAccepted === true).length,
      1,
    );
    const again = run(['--repo', REPO, '--config', s.cfg]);
    assert.equal(again.code, 0);
    assert.match(again.out, /already trusted/);
    assert.equal(run(['--check', '--repo', REPO, '--config', s.cfg]).code, 0);
  } finally {
    s.done();
  }
});

test('CLI: a fresh config file is created', () => {
  const s = scratch();
  try {
    assert.equal(existsSync(s.cfg), false);
    assert.equal(run(['--repo', REPO, '--config', s.cfg]).code, 0);
    assert.equal(run(['--check', '--repo', REPO, '--config', s.cfg]).code, 0);
  } finally {
    s.done();
  }
});

test('CLI: an unparseable config is refused and left untouched', () => {
  const s = scratch();
  try {
    writeFileSync(s.cfg, '{not json');
    const r = run(['--repo', REPO, '--config', s.cfg]);
    assert.equal(r.code, 2);
    assert.match(r.out, /refusing to touch/);
    assert.equal(readFileSync(s.cfg, 'utf8'), '{not json');
  } finally {
    s.done();
  }
});

test('CLI: a flag with no value is a usage error', () => {
  assert.equal(run(['--config']).code, 2);
});
