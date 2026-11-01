import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
// scripts/coord/cloud-env-lib.test.mjs
// Justification (new-module name-pair): cloud-env-lib.mjs is a new module (plan 4491); this is its
// name-paired test file. The page-side expression is exercised for real: it runs in a node:vm
// context against a fake `fetch` / `location`, so the same code that runs in a claude.ai tab is
// what these tests check. Never a real browser, never the network. Every token value below is a
// made-up fixture string.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import {
  boxSucceeded,
  buildSyncExpr,
  checkEnvFileSafety,
  computeEnvDiff,
  drainEnvExampleText,
  emptyValueKeys,
  ENV_ID_RX,
  hasDriftShape,
  isClaudeOrigin,
  isOutsideRepoRel,
  parseEnvFile,
  refreshOneBox,
} from './cloud-env-lib.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();

const SECRET_A = 'fake-secret-value-alpha';
const SECRET_B = 'fake-secret-value-bravo';

// ── a fake claude.ai page ────────────────────────────────────────────────────────────────────────

function resp(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

/** A fake browser tab: `evaluateInPage` runs the real expression in a vm context whose `fetch`
 *  talks to an in-memory environment box. `state.posts` records what the page sent. */
function fakeTab({
  initScript,
  persistScript = true,
  origin = 'https://claude.ai',
  box = {},
  getStatus = 200,
  postStatus = 200,
  persist = true,
  verifyStatus = 200,
  org = 'org-fixture',
  // Organizations listed BEFORE the env's owner in memberships (e.g. an API org); each answers 403.
  foreignOrgsFirst = [],
} = {}) {
  const state = { initScript, env: { ...box }, posts: [], gets: 0, foreignGets: 0 };
  const fetch = async (url, opts = {}) => {
    if (url === '/api/bootstrap') {
      const uuids = [...foreignOrgsFirst, ...(org ? [org] : [])];
      return resp(
        200,
        uuids.length
          ? { account: { memberships: uuids.map((uuid) => ({ organization: { uuid } })) } }
          : {},
      );
    }
    if (
      foreignOrgsFirst.some((f) =>
        url.startsWith(`/v1/environment_providers/private/organizations/${f}/`),
      )
    ) {
      if ((opts.method || 'GET') === 'POST') state.posts.push({ foreign: true });
      state.foreignGets += 1;
      return resp(403, { error: 'forbidden' });
    }
    if (url.startsWith(`/v1/environment_providers/private/organizations/${org}/environments/`)) {
      if ((opts.method || 'GET') === 'POST') {
        const body = JSON.parse(opts.body);
        state.posts.push(body);
        if (postStatus < 300 && persist && persistScript)
          state.initScript = body.config.init_script;
        if (postStatus < 300 && persist) state.env = { ...body.config.environment };
        // A hostile server echoing the submitted body: the page must never pass this through.
        return resp(postStatus, { echo: opts.body });
      }
      state.gets += 1;
      const status = state.gets > 1 ? verifyStatus : getStatus;
      return resp(status, {
        name: 'fixture-env',
        description: '',
        config: {
          init_script: state.initScript,
          environment: { ...state.env },
          network_config: { mode: 'fixture' },
        },
      });
    }
    return resp(404, {});
  };
  const evaluateInPage = async (_ws, expr) =>
    vm.runInNewContext(expr, { fetch, location: { origin } });
  return { state, evaluateInPage };
}

async function runExpr(tab, vars, { apply = false, allowRemove = false, initScript = null } = {}) {
  return JSON.parse(
    await tab.evaluateInPage(
      'ws://fake',
      buildSyncExpr(vars, 'env_fixture1', apply, allowRemove, initScript),
    ),
  );
}

// ── parseEnvFile / emptyValueKeys / ENV_ID_RX ────────────────────────────────────────────────────

test('parseEnvFile: KEY=value lines, comments and blanks dropped, quotes stripped, last wins, CRLF ok', () => {
  const raw = [
    '# a comment',
    '',
    'GIT_PUSH_TOKEN=abc',
    '  SPACED = "quoted value" ',
    "SINGLE='x y'",
    'not a pair',
    'DUP=first',
    'DUP=second',
    'EMPTY=',
  ].join('\r\n');
  assert.deepEqual(parseEnvFile(raw), {
    GIT_PUSH_TOKEN: 'abc',
    SPACED: 'quoted value',
    SINGLE: 'x y',
    DUP: 'second',
    EMPTY: '',
  });
  assert.deepEqual(parseEnvFile(undefined), {});
});

test('parseEnvFile: whitespace is trimmed BEFORE the quote strip; inline # is kept, comments go on their own line', () => {
  const parsed = parseEnvFile(
    [
      'TRAIL=value-with-trailing-space \t',
      'QUOTED_TRAIL="inner value"\t ',
      "SINGLE_PAD=  'padded'  ",
      'INNER_SPACE=" keep inner "',
      'HASH=abc#def # not a comment',
      'MISMATCH="abc\'',
      'ONE_QUOTE="',
    ].join('\n'),
  );
  assert.deepEqual(parsed, {
    TRAIL: 'value-with-trailing-space',
    QUOTED_TRAIL: 'inner value',
    SINGLE_PAD: 'padded',
    INNER_SPACE: ' keep inner ',
    HASH: 'abc#def # not a comment',
    MISMATCH: '"abc\'',
    ONE_QUOTE: '"',
  });
});

test('emptyValueKeys names blank keys only', () => {
  assert.deepEqual(emptyValueKeys({ A: '', B: 'x', C: '' }), ['A', 'C']);
  assert.deepEqual(emptyValueKeys(undefined), []);
});

test('ENV_ID_RX accepts a plain env id and rejects traversal / junk', () => {
  assert.ok(ENV_ID_RX.test('env_abc123'));
  for (const bad of ['env_', 'env_a/../env_b', 'abc', 'env_a b', '--apply']) {
    assert.ok(!ENV_ID_RX.test(bad), bad);
  }
});

// ── computeEnvDiff / hasDriftShape / boxSucceeded / isClaudeOrigin ───────────────────────────────

test('computeEnvDiff: names only, inherited names count as added', () => {
  const diff = computeEnvDiff({ A: SECRET_A, GONE: 'x' }, { A: SECRET_B, toString: 'y' });
  assert.deepEqual(diff, { added: ['toString'], removed: ['GONE'], changed: ['A'] });
  assert.ok(!JSON.stringify(diff).includes('fake-secret'));
});

test('hasDriftShape / boxSucceeded: dry run needs a clean, well-shaped diff; apply needs verified or noop', () => {
  const clean = { added: [], removed: [], changed: [] };
  assert.ok(hasDriftShape(clean));
  assert.ok(!hasDriftShape({ added: [], removed: [] }));
  assert.equal(boxSucceeded(clean, false), true);
  assert.equal(boxSucceeded({ ...clean, added: ['X'] }, false), false);
  assert.equal(boxSucceeded({}, false), false);
  assert.equal(boxSucceeded({ ...clean, applied: true, noop: true }, true), true);
  assert.equal(boxSucceeded({ ...clean, applied: true, verified: true }, true), true);
  assert.equal(boxSucceeded({ ...clean, applied: true }, true), false);
  assert.equal(boxSucceeded({ ...clean, refused: 'x' }, false), false);
  assert.equal(boxSucceeded({ error: 'x' }, false), false);
});

test('isClaudeOrigin: exact origin only', () => {
  assert.ok(isClaudeOrigin('https://claude.ai/code'));
  assert.ok(!isClaudeOrigin('https://claude.ai.example.org/'));
  assert.ok(!isClaudeOrigin('http://claude.ai/'));
  assert.ok(!isClaudeOrigin('not a url'));
});

// ── the page-side expression, run for real ───────────────────────────────────────────────────────

test('buildSyncExpr: a dry run reports key names and never writes', async () => {
  const tab = fakeTab({ box: { KEEP: 'same', OLD: SECRET_A } });
  const res = await runExpr(tab, { KEEP: 'same', NEW: SECRET_B });
  assert.deepEqual(
    { added: res.added, removed: res.removed, changed: res.changed, applied: res.applied },
    { added: ['NEW'], removed: ['OLD'], changed: [], applied: false },
  );
  assert.equal(tab.state.posts.length, 0);
  assert.ok(!JSON.stringify(res).includes('fake-secret'));
});

test('buildSyncExpr: apply writes the file as the whole box, keeps other config fields, verifies by re-read', async () => {
  const tab = fakeTab({ box: { A: 'old' } });
  const res = await runExpr(tab, { A: SECRET_A, B: SECRET_B }, { apply: true });
  assert.equal(res.applied, true);
  assert.equal(res.verified, true);
  assert.equal(tab.state.posts.length, 1);
  assert.deepEqual(tab.state.posts[0].config.environment, { A: SECRET_A, B: SECRET_B });
  assert.deepEqual(tab.state.posts[0].config.network_config, { mode: 'fixture' });
  assert.ok(!JSON.stringify(res).includes('fake-secret'), 'the summary carries no value');
});

test('buildSyncExpr: a box that already matches is a no-op with no POST', async () => {
  const tab = fakeTab({ box: { A: SECRET_A } });
  const res = await runExpr(tab, { A: SECRET_A }, { apply: true });
  assert.equal(res.noop, true);
  assert.equal(tab.state.posts.length, 0);
});

test('buildSyncExpr: a write that would remove a box-only key is refused unless allowRemove', async () => {
  const tab = fakeTab({ box: { A: 'x', BOX_ONLY: SECRET_A } });
  const refused = await runExpr(tab, { A: 'x' }, { apply: true });
  assert.match(refused.refused, /would REMOVE 1 key/);
  assert.equal(tab.state.posts.length, 0);
  const allowed = await runExpr(tab, { A: 'x' }, { apply: true, allowRemove: true });
  assert.equal(allowed.verified, true);
  assert.deepEqual(tab.state.env, { A: 'x' });
});

test('buildSyncExpr: a rejected POST withholds the response body (it may echo values)', async () => {
  const tab = fakeTab({ box: {}, postStatus: 422 });
  const res = await runExpr(tab, { A: SECRET_A }, { apply: true });
  assert.equal(res.applied, false);
  assert.equal(res.postStatus, 422);
  assert.ok(!JSON.stringify(res).includes('fake-secret'));
});

test('buildSyncExpr: a 2xx that did not persist is reported unverified with key names', async () => {
  const tab = fakeTab({ box: {}, persist: false });
  const res = await runExpr(tab, { A: SECRET_A }, { apply: true });
  assert.equal(res.verified, false);
  assert.deepEqual(res.verifyDiff, { added: ['A'], removed: [], changed: [] });
});

test('buildSyncExpr: a wrong origin aborts before any fetch', async () => {
  const tab = fakeTab({ origin: 'https://example.org' });
  const res = await runExpr(tab, { A: SECRET_A }, { apply: true });
  assert.match(res.error, /wrong origin/);
  assert.equal(tab.state.posts.length + tab.state.gets, 0);
});

test('buildSyncExpr: a missing org or a failed GET is a named error', async () => {
  assert.match((await runExpr(fakeTab({ org: null }), { A: '1' })).error, /org uuid not found/);
  const res = await runExpr(fakeTab({ getStatus: 404 }), { A: '1' });
  assert.equal(res.error, 'GET failed');
  assert.equal(res.status, 404);
  assert.deepEqual(res.orgStatuses, [404]);
});

test('buildSyncExpr: an API org listed first (403) is skipped; the env owner org is read and written', async () => {
  // 2026-10-11: home + zed list an api_individual org at memberships[0]; the env GET there is 403.
  const tab = fakeTab({ box: { A: 'old' }, foreignOrgsFirst: ['org-api'] });
  const dry = await runExpr(tab, { A: SECRET_A, B: SECRET_B });
  assert.equal(dry.error, undefined);
  assert.deepEqual(
    { orgIndex: dry.orgIndex, orgCount: dry.orgCount },
    { orgIndex: 1, orgCount: 2 },
  );
  assert.deepEqual(dry.added, ['B']);
  assert.deepEqual(dry.changed, ['A']);
  const res = await runExpr(tab, { A: SECRET_A, B: SECRET_B }, { apply: true });
  assert.equal(res.verified, true);
  assert.ok(
    !tab.state.posts.some((p) => p.foreign),
    'never POSTs to the org that refused the read',
  );
  assert.deepEqual(tab.state.env, { A: SECRET_A, B: SECRET_B });
  assert.ok(!JSON.stringify(res).includes('fake-secret'));
});

test('buildSyncExpr: no org can read the env -> GET failed with one status per org tried', async () => {
  const res = await runExpr(fakeTab({ getStatus: 404, foreignOrgsFirst: ['org-api'] }), { A: '1' });
  assert.equal(res.error, 'GET failed');
  assert.deepEqual(res.orgStatuses, [403, 404]);
  assert.equal(res.status, 404);
});

// ── refreshOneBox (marker mode) ──────────────────────────────────────────────────────────────────

const page = (url) => ({ url, webSocketDebuggerUrl: `ws://fake/${encodeURIComponent(url)}` });

test('refreshOneBox: no matching tab, and more than one, are refused before the page is touched', async () => {
  let evaluated = 0;
  const ev = async () => {
    evaluated += 1;
    return '{}';
  };
  const none = await refreshOneBox({
    envId: 'env_x1',
    marker: 'claude.ai',
    vars: {},
    deps: { pageTargets: async () => [page('https://example.org/')], evaluateInPage: ev },
  });
  assert.equal(none.kind, 'no-tab');
  const two = await refreshOneBox({
    envId: 'env_x1',
    marker: 'claude.ai',
    vars: {},
    deps: {
      pageTargets: async () => [page('https://claude.ai/code'), page('https://claude.ai/new')],
      evaluateInPage: ev,
    },
  });
  assert.equal(two.kind, 'multi-tab');
  assert.equal(evaluated, 0);
});

test('refreshOneBox: runs the real expression in the one matching tab and adds pageUrl', async () => {
  const tab = fakeTab({ box: { A: '1' } });
  const res = await refreshOneBox({
    envId: 'env_x1',
    marker: 'claude.ai',
    vars: { A: '1', B: SECRET_A },
    apply: false,
    deps: {
      pageTargets: async () => [page('https://claude.ai/code')],
      evaluateInPage: tab.evaluateInPage,
    },
  });
  assert.deepEqual(res.added, ['B']);
  assert.equal(res.pageUrl, 'https://claude.ai/code');
});

test('refreshOneBox: a null or non-JSON page result is unreadable / unparseable, never echoed', async () => {
  const base = { envId: 'env_x1', marker: 'claude.ai', vars: {} };
  const pt = async () => [page('https://claude.ai/code')];
  const nul = await refreshOneBox({
    ...base,
    deps: { pageTargets: pt, evaluateInPage: async () => null },
  });
  assert.equal(nul.kind, 'unreadable');
  const junk = await refreshOneBox({
    ...base,
    deps: { pageTargets: pt, evaluateInPage: async () => `not json ${SECRET_A}` },
  });
  assert.equal(junk.kind, 'unparseable');
  assert.ok(!JSON.stringify(junk).includes('fake-secret'));
});

test('refreshOneBox: an empty value is refused before any tab is listed, naming the key only', async () => {
  let listed = 0;
  const res = await refreshOneBox({
    envId: 'env_x1',
    marker: 'claude.ai',
    vars: { FULL: SECRET_A, BLANK: '' },
    apply: false,
    deps: {
      pageTargets: async () => {
        listed += 1;
        return [];
      },
    },
  });
  assert.equal(res.kind, 'empty-value');
  assert.deepEqual(res.emptyKeys, ['BLANK']);
  assert.match(res.error, /empty value for: BLANK\b/);
  assert.equal(listed, 0);
  assert.ok(!JSON.stringify(res).includes('fake-secret'));
});

test('refreshOneBox: exactUrl mode with no expected account fails closed', async () => {
  const res = await refreshOneBox({
    envId: 'env_x1',
    exactUrl: 'https://claude.ai/code#x',
    vars: {},
    deps: { pageTargets: async () => [page('https://claude.ai/code#x')] },
  });
  assert.equal(res.kind, 'no-account-on-record');
});

// ── checkEnvFileSafety ───────────────────────────────────────────────────────────────────────────

function fakeGit({ tracked = false, ignored = 0 } = {}) {
  const calls = [];
  const runGit = (args) => {
    calls.push(args[0]);
    if (args[0] === 'ls-files') return { status: tracked ? 0 : 1 };
    if (args[0] === 'check-ignore') return { status: ignored };
    return { status: 128 };
  };
  return { calls, runGit };
}

test('checkEnvFileSafety: a tracked file is refused with the fix named', () => {
  const g = fakeGit({ tracked: true });
  const r = checkEnvFileSafety({ repoRoot: tmpdir(), filePath: 'drain.env', runGit: g.runGit });
  assert.equal(r.ok, false);
  assert.match(r.reason, /TRACKED/);
  assert.match(r.reason, /git rm --cached drain\.env/);
});

test('checkEnvFileSafety: an untracked but not-ignored file is refused; an ignored one passes', () => {
  const notIgnored = checkEnvFileSafety({
    repoRoot: tmpdir(),
    filePath: 'drain.env',
    runGit: fakeGit({ ignored: 1 }).runGit,
  });
  assert.equal(notIgnored.ok, false);
  assert.match(notIgnored.reason, /NOT git-ignored/);
  const ok = checkEnvFileSafety({
    repoRoot: tmpdir(),
    filePath: 'drain.env',
    runGit: fakeGit({ ignored: 0 }).runGit,
  });
  assert.deepEqual(ok, { ok: true, outsideRepo: false });
});

test('checkEnvFileSafety: any other git failure fails closed', () => {
  const r = checkEnvFileSafety({
    repoRoot: tmpdir(),
    filePath: 'drain.env',
    runGit: fakeGit({ ignored: 128 }).runGit,
  });
  assert.equal(r.ok, false);
  const spawnFail = checkEnvFileSafety({
    repoRoot: tmpdir(),
    filePath: 'drain.env',
    runGit: () => ({ status: null, error: new Error('ENOENT') }),
  });
  assert.equal(spawnFail.ok, false);
});

test('isOutsideRepoRel: only a whole .. segment or an absolute path is outside', () => {
  const win = { pathSep: '\\', isAbs: (p) => /^[A-Za-z]:[\\/]/.test(p) };
  const posix = { pathSep: '/', isAbs: (p) => p.startsWith('/') };
  for (const opts of [win, posix]) {
    assert.equal(isOutsideRepoRel('..', opts), true);
    assert.equal(isOutsideRepoRel('../x/cloud.env', opts), true);
    assert.equal(isOutsideRepoRel('..env', opts), false);
    assert.equal(isOutsideRepoRel('..secrets/drain.env', opts), false);
    assert.equal(isOutsideRepoRel('drain.env', opts), false);
  }
  assert.equal(isOutsideRepoRel('..\\x\\cloud.env', win), true);
  assert.equal(
    isOutsideRepoRel('..\\x', posix),
    false,
    'a backslash is a file-name character on POSIX',
  );
  assert.equal(isOutsideRepoRel('D:\\other\\cloud.env', win), true);
  assert.equal(isOutsideRepoRel('/elsewhere/cloud.env', posix), true);
});

test('checkEnvFileSafety: an in-repo file whose name starts with .. still gets the git checks', () => {
  const g = fakeGit({ tracked: true });
  const r = checkEnvFileSafety({ repoRoot: tmpdir(), filePath: '..env', runGit: g.runGit });
  assert.equal(r.ok, false);
  assert.match(r.reason, /TRACKED/);
  assert.deepEqual(g.calls, ['ls-files']);
  const r2 = checkEnvFileSafety({
    repoRoot: tmpdir(),
    filePath: '..secrets/drain.env',
    runGit: fakeGit({ ignored: 1 }).runGit,
  });
  assert.equal(r2.ok, false);
  assert.match(r2.reason, /NOT git-ignored/);
});

test('checkEnvFileSafety: the repository root itself is refused', () => {
  const r = checkEnvFileSafety({ repoRoot: tmpdir(), filePath: '.', runGit: fakeGit().runGit });
  assert.equal(r.ok, false);
});

test('checkEnvFileSafety: a file outside the repository never asks git', () => {
  const g = fakeGit();
  const repoRoot = join(tmpdir(), 'repo-fixture');
  const r = checkEnvFileSafety({
    repoRoot,
    filePath: join(tmpdir(), 'elsewhere', 'cloud.env'),
    runGit: g.runGit,
  });
  assert.deepEqual(r, { ok: true, outsideRepo: true });
  assert.deepEqual(g.calls, []);
});

test('checkEnvFileSafety: real git, a .gitignore line is what makes the file safe', (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'cloud-env-safety-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const init = spawnSync('git', ['init', '-q', repo], { stdio: 'ignore' });
  if (init.status !== 0) {
    t.skip('git is not available');
    return;
  }
  writeFileSync(join(repo, 'drain.env'), 'GIT_PUSH_TOKEN=fixture\n');
  const before = checkEnvFileSafety({ repoRoot: repo, filePath: 'drain.env' });
  assert.equal(before.ok, false);
  assert.match(before.reason, /NOT git-ignored/);
  writeFileSync(join(repo, '.gitignore'), 'drain.env\n');
  assert.deepEqual(checkEnvFileSafety({ repoRoot: repo, filePath: 'drain.env' }), {
    ok: true,
    outsideRepo: false,
  });
});

// ── drainEnvExampleText ──────────────────────────────────────────────────────────────────────────

test('drainEnvExampleText: names only, the optional line commented out', () => {
  const text = drainEnvExampleText();
  assert.deepEqual(parseEnvFile(text), { GIT_PUSH_TOKEN: '' });
  assert.match(text, /^# CODEX_LOGIN_B64=$/m);
  assert.match(text, /docs\/coord\/cloud-setup\.md/);
  const custom = drainEnvExampleText({ gitPatEnvVar: 'MY_PUSH', codexAuthEnvVar: 'MY_LOGIN' });
  assert.deepEqual(parseEnvFile(custom), { MY_PUSH: '' });
  assert.match(custom, /^# MY_LOGIN=$/m);
});

test('init script null preserves the fetched script during a variable write', async () => {
  const tab = fakeTab({ initScript: 'fixture-old-script' });
  const result = await runExpr(tab, { A: SECRET_A }, { apply: true, initScript: null });
  assert.equal(tab.state.posts[0].config.init_script === 'fixture-old-script', true);
  assert.equal(Object.hasOwn(result, 'initScriptChanged'), false);
  assert.equal(Object.hasOwn(result, 'initScriptVerified'), false);
});

test('setup-only drift writes and verifies without exposing script text', async () => {
  const tab = fakeTab({ initScript: 'fixture-old-script' });
  const result = await runExpr(tab, {}, { apply: true, initScript: 'fixture-new-script' });
  assert.equal(tab.state.posts.length, 1);
  assert.equal(tab.state.posts[0].config.init_script === 'fixture-new-script', true);
  assert.equal(result.initScriptChanged, true);
  assert.equal(result.initScriptVerified, true);
  assert.equal(result.verified, true);
  assert.equal(JSON.stringify(result).includes('fixture-new-script'), false);
  assert.equal(JSON.stringify(result).includes('fixture-old-script'), false);
});

test('setup comparison ignores trailing spaces and end-of-file newlines, preserving internal spaces', async () => {
  const tab = fakeTab({ initScript: 'fixture line  \nnext\n\n' });
  const result = await runExpr(tab, {}, { apply: true, initScript: 'fixture line\nnext\n' });
  assert.equal(result.initScriptChanged, false);
  assert.equal(result.initScriptVerified, true);
  assert.equal(result.noop, true);
  assert.equal(tab.state.posts.length, 0);
  const changed = await runExpr(tab, {}, { initScript: 'fixture  line\nnext\n' });
  assert.equal(changed.initScriptChanged, true);
  assert.equal(boxSucceeded(changed, false), false);
});

// Review finding afef8f (plan 4879): bash on the Linux box reads `set -e\r` as a bad option, so a
// CRLF box is broken and must show as drift, never as in sync with the LF master.
test('a CRLF box script is drift, because bash cannot run it', async () => {
  for (const boxScript of ['fixture line\r\nnext\r\n', 'fixture line\nnext\r\n', 'next\r']) {
    const tab = fakeTab({ initScript: boxScript });
    const master = boxScript === 'next\r' ? 'next\n' : 'fixture line\nnext\n';
    const result = await runExpr(tab, {}, { initScript: master });
    assert.equal(result.initScriptChanged, true, JSON.stringify(boxScript));
    assert.equal(boxSucceeded(result, false), false);
  }
});

test('a successful POST without persisted setup is not verified', async () => {
  const tab = fakeTab({ initScript: 'fixture-old-script', persistScript: false });
  const result = await runExpr(tab, {}, { apply: true, initScript: 'fixture-new-script' });
  assert.equal(result.initScriptVerified, false);
  assert.equal(result.verified, false);
  assert.equal(boxSucceeded(result, true), false);
});

test('setup verify GET failure is reported without script content', async () => {
  const tab = fakeTab({ verifyStatus: 503 });
  const result = await runExpr(tab, {}, { apply: true, initScript: 'fixture-new-script' });
  assert.equal(result.initScriptVerified, false);
  assert.equal(result.verified, false);
  assert.equal(result.verifyStatus, 503);
  assert.equal(JSON.stringify(result).includes('fixture-new-script'), false);
});
