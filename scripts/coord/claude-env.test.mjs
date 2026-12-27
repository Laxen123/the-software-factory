// scripts/coord/claude-env.test.mjs — moved from scripts/fb-responder/classify.test.mjs
// (plan 3959 T2), alongside the cleanClaudeEnv it name-pairs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ACCOUNT_OVERRIDE_VARS,
  DISABLE_HOOKS_ARGS,
  WORKER_ISOLATION_ARGS,
  cleanClaudeEnv,
  isAiKeyOf,
  withoutPaidKeys,
} from './claude-env.mjs';
import { repoRootFrom } from './scripts-anchor.mjs';

test('cleanClaudeEnv strips CLAUDE_CODE_OAUTH_TOKEN and ANTHROPIC_API_KEY, keeps everything else', () => {
  const source = {
    CLAUDE_CODE_OAUTH_TOKEN: 'foreign-token',
    ANTHROPIC_API_KEY: 'foreign-key',
    CLAUDE_CONFIG_DIR: '/opt/claude-config',
    PATH: '/usr/bin',
  };
  const cleaned = cleanClaudeEnv(source);
  assert.equal(cleaned.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.equal(cleaned.ANTHROPIC_API_KEY, undefined);
  assert.equal(cleaned.CLAUDE_CONFIG_DIR, '/opt/claude-config');
  assert.equal(cleaned.PATH, '/usr/bin');
});

test('cleanClaudeEnv does not mutate the source object', () => {
  const source = { CLAUDE_CODE_OAUTH_TOKEN: 'foreign-token' };
  cleanClaudeEnv(source);
  assert.equal(source.CLAUDE_CODE_OAUTH_TOKEN, 'foreign-token');
});

test('withoutPaidKeys drops every AI key and what allows one, and nothing else', () => {
  const kept = {
    PATH: 'x',
    CLAUDE_CONFIG_DIR: 'c',
    CODEX_HOME: 'h',
    PLACES_API_KEY: 'places',
    META_KEY: 'm',
  };
  const dropped = [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_API_KEY_HOME',
    'anthropic_api_key_z',
    'OPENAI_API_KEY',
    'OPENAI_API_KEY_2',
    'OPENAI_BATCH_API_KEY',
    'CODEX_API_KEY',
    'MUSE_API_KEY',
    'META_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'OPENAI_API_TOKEN_WORK',
    'GROK_ACCESS_KEY',
    'OPENAI_SECRET_KEY',
    'ANTHROPIC_SECRET',
    'MISTRAL_API_KEY',
    'OPENROUTER_API_KEY',
    'VETAPP_PAID_AI_KEY_TOKEN',
    'VETAPP_PAID_AI_KEY_RUN',
  ];
  const source = Object.freeze({
    ...kept,
    ...Object.fromEntries(dropped.map((name) => [name, 'test-key'])),
  });
  assert.deepEqual(withoutPaidKeys(source), kept);
});

test('a key name belongs to its own vendor, and every name an approval takes is one that is stripped', () => {
  for (const [vendor, name] of [
    ['anthropic', 'ANTHROPIC_API_KEY_Z_PROD'],
    ['openai', 'OPENAI_BATCH_API_KEY'],
    ['openai', 'CODEX_API_KEY'],
    ['meta', 'MUSE_API_KEY'],
    ['google', 'GEMINI_API_KEY'],
    ['xai', 'XAI_API_KEY'],
    ['mistral', 'MISTRAL_API_KEY'],
    ['openrouter', 'OPENROUTER_API_KEY'],
  ]) {
    assert.ok(isAiKeyOf(vendor, name), name);
    assert.deepEqual(withoutPaidKeys({ [name]: 'test-key' }), {}, name);
  }
  for (const [vendor, name] of [
    ['openai', 'ANTHROPIC_API_KEY'],
    ['anthropic', 'ANTHROPIC_KEY'],
    ['anthropic', 'anthropic_api_key'],
    ['acme', 'ACME_API_KEY'],
    ['constructor', 'ANTHROPIC_API_KEY'],
    ['google', 'GOOGLE_PLACES_API_KEY'],
  ])
    assert.ok(!isAiKeyOf(vendor, name), `${vendor} ${name}`);
});

// plan 5383: the account-scrub list exists twice, here and in the Python helper every
// `claude -p` launcher under backend/scripts uses. They must name the same variables, or one
// language's children bill a foreign account again. The Python constant is read from its source
// (no Python runtime in this suite); a checkout without the Python twin (the coord kit copied
// into another repo) has nothing to drift against.
const PY_TWIN = join(
  repoRootFrom(dirname(fileURLToPath(import.meta.url))),
  'backend',
  'scripts',
  'lib',
  'claude_hooks.py',
);

test(
  'ACCOUNT_OVERRIDE_VARS matches claude_hooks.py _ACCOUNT_OVERRIDE_VARS (drift test)',
  { skip: !existsSync(PY_TWIN) && 'no backend/scripts/lib/claude_hooks.py in this checkout' },
  () => {
    const src = readFileSync(PY_TWIN, 'utf8');
    const m = /^_ACCOUNT_OVERRIDE_VARS\s*=\s*\(([^)]*)\)/m.exec(src);
    assert.ok(m, 'claude_hooks.py no longer defines _ACCOUNT_OVERRIDE_VARS as a tuple literal');
    const py = [...m[1].matchAll(/["']([A-Z0-9_]+)["']/g)].map((x) => x[1]);
    assert.deepEqual([...py].sort(), [...ACCOUNT_OVERRIDE_VARS].sort());
  },
);

test(
  'WORKER_ISOLATION_ARGS and DISABLE_HOOKS_ARGS match claude_hooks.py (drift test)',
  { skip: !existsSync(PY_TWIN) && 'no backend/scripts/lib/claude_hooks.py in this checkout' },
  () => {
    const src = readFileSync(PY_TWIN, 'utf8');
    const strings = (re) => {
      const m = re.exec(src);
      assert.ok(m, 'claude_hooks.py no longer defines the constant as a tuple literal: ' + re);
      return [...m[1].matchAll(/["']([^"']+)["']/g)].map((x) => x[1]);
    };
    assert.deepEqual(
      [...WORKER_ISOLATION_ARGS],
      strings(/^WORKER_ISOLATION_ARGS[^=]*=\s*\(([^)]*)\)/m),
    );
    const settings = /^DISABLE_HOOKS_SETTINGS\s*=\s*'([^']*)'/m.exec(src);
    assert.ok(settings, 'claude_hooks.py no longer defines DISABLE_HOOKS_SETTINGS');
    assert.deepEqual([...DISABLE_HOOKS_ARGS], ['--settings', settings[1]]);
  },
);
