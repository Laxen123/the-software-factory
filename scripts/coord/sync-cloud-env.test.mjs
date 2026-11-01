// scripts/coord/sync-cloud-env.test.mjs
// Justification (new-module name-pair): sync-cloud-env.mjs is a new command (plan 4491); this is its
// name-paired test file. `main` runs end to end with injected IO: a fake repo root, a fake file, a
// fake git, and a fake claude.ai tab that runs the REAL page-side expression in a node:vm context.
// The central property pinned here: no value from the env file ever reaches stdout or stderr.
// Every token value below is a made-up fixture string.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import vm from 'node:vm';
import { drainEnvExampleText } from './cloud-env-lib.mjs';
import { describeResult, EXIT, exitCodeFor, main, parseArgs } from './sync-cloud-env.mjs';

const SECRET_1 = 'fake-token-value-one';
const SECRET_2 = 'fake-token-value-two';
const FIXTURE_ROOT = join(tmpdir(), 'sync-cloud-env-fixture-repo');

function resp(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

/** In-memory claude.ai environment box behind a fake tab; runs the real expression in a vm. */
function fakeBox(initial = {}) {
  const state = { env: { ...initial }, posts: 0 };
  const fetch = async (url, opts = {}) => {
    if (url === '/api/bootstrap')
      return resp(200, { account: { memberships: [{ organization: { uuid: 'org-x' } }] } });
    if ((opts.method || 'GET') === 'POST') {
      state.posts += 1;
      state.env = { ...JSON.parse(opts.body).config.environment };
      return resp(200, { echo: opts.body });
    }
    return resp(200, { name: 'n', description: '', config: { environment: { ...state.env } } });
  };
  return {
    state,
    deps: {
      pageTargets: async () => [
        { url: 'https://claude.ai/code', webSocketDebuggerUrl: 'ws://fake' },
      ],
      evaluateInPage: async (_ws, expr) =>
        vm.runInNewContext(expr, { fetch, location: { origin: 'https://claude.ai' } }),
    },
  };
}

/** Run main with captured output and safe defaults; `overrides` replaces any io field. */
async function run(argv, overrides = {}) {
  const lines = [];
  const io = {
    out: (s) => lines.push(['out', s]),
    err: (s) => lines.push(['err', s]),
    repoRoot: FIXTURE_ROOT,
    loadConfig: () => ({ cloudEnvFile: 'drain.env' }),
    fileExists: () => true,
    readFile: () => `GIT_PUSH_TOKEN=${SECRET_1}\nCODEX_LOGIN_B64=${SECRET_2}\n`,
    runGit: (args) => ({ status: args[0] === 'check-ignore' ? 0 : 1 }), // untracked + ignored
    ...overrides,
  };
  const code = await main(argv, io);
  const text = lines.map(([, s]) => s).join('\n');
  return { code, lines, text };
}

function assertNoValues(text) {
  assert.ok(!text.includes('fake-token-value'), `a value leaked into the output:\n${text}`);
}

// ── parseArgs ────────────────────────────────────────────────────────────────────────────────────

test('parseArgs: dry run by default; --env required and validated', () => {
  assert.deepEqual(parseArgs(['--env', 'env_abc1']), {
    env: 'env_abc1',
    file: null,
    cdpPort: null,
    marker: 'claude.ai',
    apply: false,
    allowRemove: false,
  });
  assert.match(parseArgs([]).error, /missing --env/);
  assert.match(parseArgs(['--env', 'env_a/../env_b']).error, /not a valid environment id/);
  assert.match(parseArgs(['--env', '--apply']).error, /./);
});

test('parseArgs: --apply, --dry-run wins, --allow-remove, --file, --marker, --cdp-port', () => {
  const a = parseArgs([
    '--env',
    'env_abc1',
    '--apply',
    '--allow-remove',
    '--file',
    'secrets/cloud.env',
    '--marker',
    'claude.ai/code',
    '--cdp-port',
    '9444',
  ]);
  assert.equal(a.apply, true);
  assert.equal(a.allowRemove, true);
  assert.equal(a.file, 'secrets/cloud.env');
  assert.equal(a.marker, 'claude.ai/code');
  assert.equal(a.cdpPort, '9444');
  assert.equal(parseArgs(['--env', 'env_abc1', '--apply', '--dry-run']).apply, false);
});

test('parseArgs: bad --cdp-port, empty --marker, unknown flag and stray positional are rejected', () => {
  for (const port of ['0', '70000', 'abc', '12.5']) {
    assert.match(parseArgs(['--env', 'env_abc1', '--cdp-port', port]).error, /--cdp-port/, port);
  }
  assert.match(parseArgs(['--env', 'env_abc1', '--marker', ' ']).error, /--marker/);
  assert.ok(parseArgs(['--env', 'env_abc1', '--nope']).error);
  assert.ok(parseArgs(['--env', 'env_abc1', 'stray']).error);
});

// ── exitCodeFor / describeResult ─────────────────────────────────────────────────────────────────

test('exitCodeFor: the documented table', () => {
  const clean = { added: [], removed: [], changed: [] };
  assert.equal(exitCodeFor({ kind: 'no-tab' }, false), EXIT.TAB);
  assert.equal(exitCodeFor({ kind: 'multi-tab' }, false), EXIT.TAB);
  assert.equal(exitCodeFor({ kind: 'unreadable' }, false), EXIT.UNREADABLE);
  assert.equal(exitCodeFor({ kind: 'unparseable' }, false), EXIT.UNREADABLE);
  assert.equal(exitCodeFor({ error: 'GET failed' }, false), EXIT.PAGE_ERROR);
  assert.equal(exitCodeFor({ ...clean, refused: 'x' }, true), EXIT.REFUSED_REMOVE);
  assert.equal(exitCodeFor(clean, false), EXIT.OK);
  assert.equal(exitCodeFor({ ...clean, added: ['A'] }, false), EXIT.DRIFT);
  assert.equal(exitCodeFor({}, false), EXIT.UNREADABLE);
  assert.equal(
    exitCodeFor({ ...clean, applied: false, postStatus: 400 }, true),
    EXIT.WRITE_REJECTED,
  );
  assert.equal(exitCodeFor({ ...clean, applied: true, noop: true }, true), EXIT.OK);
  assert.equal(exitCodeFor({ ...clean, applied: true, verified: true }, true), EXIT.OK);
  assert.equal(exitCodeFor({ ...clean, applied: true, verified: false }, true), EXIT.NOT_VERIFIED);
});

test('describeResult: plain lines for drift and for a clean box', () => {
  assert.match(
    describeResult({ added: ['A'], removed: [], changed: [] }, false),
    /differs.*--apply/,
  );
  assert.match(describeResult({ added: [], removed: [], changed: [] }, false), /already matches/);
});

// ── main, end to end ─────────────────────────────────────────────────────────────────────────────

test('main: dry run against a drifted box exits 10, names keys, prints no value, writes nothing', async () => {
  const box = fakeBox({ GIT_PUSH_TOKEN: 'old-fixture' });
  const r = await run(['--env', 'env_abc1'], { deps: box.deps });
  assert.equal(r.code, EXIT.DRIFT);
  assert.match(r.text, /CODEX_LOGIN_B64/);
  assert.match(r.text, /GIT_PUSH_TOKEN/);
  assert.equal(box.state.posts, 0);
  assertNoValues(r.text);
});

test('main: --apply writes the box from the file, re-reads it, exits 0, prints no value', async () => {
  const box = fakeBox({ GIT_PUSH_TOKEN: 'old-fixture' });
  const r = await run(['--env', 'env_abc1', '--apply'], { deps: box.deps });
  assert.equal(r.code, EXIT.OK);
  assert.deepEqual(box.state.env, { GIT_PUSH_TOKEN: SECRET_1, CODEX_LOGIN_B64: SECRET_2 });
  assertNoValues(r.text);
  const again = await run(['--env', 'env_abc1'], { deps: box.deps });
  assert.equal(again.code, EXIT.OK, 'a dry run right after the write shows no drift');
});

test('main: a key that only lives in the box blocks --apply (exit 7) until --allow-remove', async () => {
  const box = fakeBox({ BOX_ONLY: 'fixture', GIT_PUSH_TOKEN: SECRET_1 });
  const refused = await run(['--env', 'env_abc1', '--apply'], { deps: box.deps });
  assert.equal(refused.code, EXIT.REFUSED_REMOVE);
  assert.match(refused.text, /BOX_ONLY/);
  assert.equal(box.state.posts, 0);
  const ok = await run(['--env', 'env_abc1', '--apply', '--allow-remove'], { deps: box.deps });
  assert.equal(ok.code, EXIT.OK);
  assert.ok(!('BOX_ONLY' in box.state.env));
  assertNoValues(refused.text + ok.text);
});

test('main: a tracked or un-ignored env file is refused (exit 9) and never read', async () => {
  const readFile = () => {
    throw new Error('the file must not be read when it is unsafe');
  };
  const tracked = await run(['--env', 'env_abc1'], {
    readFile,
    runGit: (args) => ({ status: args[0] === 'ls-files' ? 0 : 1 }),
  });
  assert.equal(tracked.code, EXIT.UNSAFE_FILE);
  assert.match(tracked.text, /TRACKED/);
  const notIgnored = await run(['--env', 'env_abc1'], {
    readFile,
    runGit: () => ({ status: 1 }),
  });
  assert.equal(notIgnored.code, EXIT.UNSAFE_FILE);
  assert.match(notIgnored.text, /NOT git-ignored/);
});

test('main: the file path comes from --file, else coord.config.json cloudEnvFile', async () => {
  const asked = [];
  const fileExists = (p) => {
    asked.push(p);
    return false;
  };
  const fromConfig = await run(['--env', 'env_abc1'], {
    fileExists,
    loadConfig: () => ({ cloudEnvFile: 'config/cloud.env' }),
  });
  assert.equal(fromConfig.code, EXIT.FILE);
  assert.equal(asked[0], join(FIXTURE_ROOT, 'config', 'cloud.env'));
  await run(['--env', 'env_abc1', '--file', 'other.env'], { fileExists });
  assert.equal(asked[1], join(FIXTURE_ROOT, 'other.env'));
});

test('main: an empty file exits 1', async () => {
  const empty = await run(['--env', 'env_abc1'], { readFile: () => '# nothing\n' });
  assert.equal(empty.code, EXIT.FILE);
});

test('main: an empty value is REFUSED (exit 11) on a dry run and on --apply, naming the key, sending nothing', async () => {
  for (const argv of [
    ['--env', 'env_abc1'],
    ['--env', 'env_abc1', '--apply'],
  ]) {
    let touched = 0;
    const box = fakeBox({ GIT_PUSH_TOKEN: 'working-fixture' });
    const blank = await run(argv, {
      deps: {
        pageTargets: async () => {
          touched += 1;
          return box.deps.pageTargets();
        },
        evaluateInPage: box.deps.evaluateInPage,
      },
      readFile: () => `GIT_PUSH_TOKEN=\nCODEX_LOGIN_B64=${SECRET_2}\n`,
    });
    assert.equal(blank.code, EXIT.EMPTY_VALUE);
    assert.equal(EXIT.EMPTY_VALUE, 11);
    assert.match(blank.text, /empty value for: GIT_PUSH_TOKEN/);
    assert.match(blank.text, /comment the line out/);
    assert.equal(touched, 0, 'no tab was even looked up');
    assert.deepEqual(box.state.env, { GIT_PUSH_TOKEN: 'working-fixture' });
    assertNoValues(blank.text);
  }
});

test('main: the empty-value refusal runs before the CDP layer and names the file path and key', async () => {
  // No io.deps: the REAL pageTargets would reach the global fetch. A stub counts any CDP call.
  let cdpCalls = 0;
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    cdpCalls += 1;
    return { ok: true, json: async () => [] };
  };
  let r;
  try {
    r = await run(['--env', 'env_abc1', '--apply', '--cdp-port', '4567'], {
      readFile: () => `GIT_PUSH_TOKEN=${SECRET_1}\nEMPTY_ONE=\n`,
    });
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(r.code, EXIT.EMPTY_VALUE);
  assert.equal(cdpCalls, 0, 'no CDP request was made');
  const line = r.lines.find(([, s]) => /refusing/.test(s))[1];
  assert.ok(line.includes(join(FIXTURE_ROOT, 'drain.env')), 'the env file path is named');
  assert.match(line, /empty value for: EMPTY_ONE\b/);
  assert.ok(!r.text.includes('key(s) from'), 'refused before the run status line');
  assertNoValues(r.text);
});

test('main: an untouched copy of drain.env.example is refused; a commented-out optional line is fine', async () => {
  const untouched = await run(['--env', 'env_abc1'], { readFile: () => drainEnvExampleText() });
  assert.equal(untouched.code, EXIT.EMPTY_VALUE);
  const box = fakeBox({});
  const filled = await run(['--env', 'env_abc1', '--apply'], {
    deps: box.deps,
    readFile: () =>
      drainEnvExampleText().replace(/^GIT_PUSH_TOKEN=$/m, `GIT_PUSH_TOKEN=${SECRET_1}`),
  });
  assert.equal(filled.code, EXIT.OK);
  assert.deepEqual(Object.keys(box.state.env), ['GIT_PUSH_TOKEN']);
  assertNoValues(filled.text);
});

test('main: two matching tabs exit 3 without touching either', async () => {
  let evaluated = 0;
  const r = await run(['--env', 'env_abc1'], {
    deps: {
      pageTargets: async () => [
        { url: 'https://claude.ai/code', webSocketDebuggerUrl: 'ws://a' },
        { url: 'https://claude.ai/new', webSocketDebuggerUrl: 'ws://b' },
      ],
      evaluateInPage: async () => {
        evaluated += 1;
        return '{}';
      },
    },
  });
  assert.equal(r.code, EXIT.TAB);
  assert.equal(evaluated, 0);
  assert.match(r.text, /--marker/);
});

test('main: --cdp-port reaches the CDP endpoint', async () => {
  const urls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    urls.push(url);
    return { ok: true, json: async () => [] };
  };
  try {
    const r = await run(['--env', 'env_abc1', '--cdp-port', '4567']);
    assert.equal(r.code, EXIT.TAB);
  } finally {
    globalThis.fetch = original;
  }
  assert.deepEqual(urls, ['http://127.0.0.1:4567/json/list']);
});

test('main: bad arguments exit 2 before anything else runs', async () => {
  const r = await run(['--env', 'nope'], {
    fileExists: () => {
      throw new Error('must not be reached');
    },
  });
  assert.equal(r.code, EXIT.ARGS);
});
