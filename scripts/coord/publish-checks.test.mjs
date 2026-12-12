import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();

// Why this file exists: publish-checks.mjs is a new core module (plan 7369 T4) and its name-pair.
// It judges the seam by running a stub command from a scratch repo's push table; no real check runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';
import { runPublishChecks } from './publish-checks.mjs';
import { tmpdir } from 'node:os';

const mkdtempSync = trackedMkdtempSync();

const STUB = `import { readFileSync } from 'node:fs';
const files = readFileSync(0, 'utf8').split('\\n').filter(Boolean);
let code = 0;
for (const f of files) {
  const text = readFileSync(f, 'utf8');
  if (text.includes('CRASH')) code = code || 2;
  if (text.includes('FORBIDDEN-WORD')) {
    console.log('stub: FINDING ' + f);
    code = 3;
  }
}
process.exit(code);
`;

function row(extra = {}) {
  return {
    name: 'word-check',
    mode: 'block',
    argv: ['node', 'stub.mjs'],
    publishArgv: ['node', 'stub.mjs'],
    refs: 'any',
    args: 'changed-stdin',
    changed: '^docs/.*\\.md$',
    refuseOn: [3],
    owner: 'core',
    ...extra,
  };
}

function repo(rowExtra, { config } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'publish-checks-'));
  mkdirSync(join(dir, 'docs'));
  writeFileSync(join(dir, 'stub.mjs'), STUB);
  writeFileSync(join(dir, 'docs', 'bad.md'), 'a FORBIDDEN-WORD here\n');
  writeFileSync(join(dir, 'docs', 'ok.md'), 'clean\n');
  writeFileSync(join(dir, 'docs', 'crash.md'), 'CRASH\n');
  writeFileSync(join(dir, 'other.txt'), 'FORBIDDEN-WORD\n');
  const body = config !== undefined ? config : { prePush: { steps: [row(rowExtra)] } };
  if (body !== null)
    writeFileSync(
      join(dir, 'coord.config.json'),
      typeof body === 'string' ? body : JSON.stringify(body),
    );
  return dir;
}

function run(dir, paths, extra = {}) {
  const lines = [];
  const res = runPublishChecks({
    dir,
    paths,
    log: (l) => lines.push(l),
    env: { PATH: process.env.PATH },
    ...extra,
  });
  return { res, lines };
}

test('a matching file holding the word refuses and the stub line is logged', () => {
  const dir = repo();
  const { res, lines } = run(dir, ['docs/bad.md', 'docs/ok.md']);
  assert.deepEqual(res.refused, [{ name: 'word-check', code: 3 }]);
  assert.deepEqual(res.ran, ['word-check']);
  assert.ok(lines.includes('stub: FINDING docs/bad.md'), lines.join('|'));
});

test('a clean file passes', () => {
  const { res, lines } = run(repo(), ['docs/ok.md']);
  assert.deepEqual(res, { refused: [], ran: ['word-check'] });
  assert.deepEqual(lines, []);
});

test('a path outside the row pattern never spawns the command', () => {
  const { res, lines } = run(repo(), ['other.txt']);
  assert.deepEqual(res, { refused: [], ran: [] });
  assert.deepEqual(lines, []);
});

test('a row with no publishArgv is not run', () => {
  const dir = repo({ publishArgv: undefined });
  const { res } = run(dir, ['docs/bad.md']);
  assert.deepEqual(res, { refused: [], ran: [] });
});

test('exit 2 goes on with the could-not-judge line', () => {
  const { res, lines } = run(repo(), ['docs/crash.md']);
  assert.deepEqual(res.refused, []);
  assert.ok(
    lines.includes('publish: word-check could not judge (exit 2); the publish goes on'),
    lines.join('|'),
  );
});

test('a missing command goes on with the could-not-start line', () => {
  const dir = repo({ publishArgv: ['definitely-not-a-command-xyz'] });
  const { res, lines } = run(dir, ['docs/bad.md']);
  assert.deepEqual(res.refused, []);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^publish: word-check could not start: /);
});

test('the same row in print mode never refuses', () => {
  const { res } = run(repo({ mode: 'print' }), ['docs/bad.md']);
  assert.deepEqual(res.refused, []);
  assert.deepEqual(res.ran, ['word-check']);
});

test('a block row with no refuseOn refuses on any non-zero exit', () => {
  const { res } = run(repo({ refuseOn: undefined }), ['docs/crash.md']);
  assert.deepEqual(res.refused, [{ name: 'word-check', code: 2 }]);
});

test('no coord.config.json means no spawn and no line', () => {
  const { res, lines } = run(repo(undefined, { config: null }), ['docs/bad.md']);
  assert.deepEqual(res, { refused: [], ran: [] });
  assert.deepEqual(lines, []);
});

test('a config with no prePush key means no spawn and no line', () => {
  const { res, lines } = run(repo(undefined, { config: { other: 1 } }), ['docs/bad.md']);
  assert.deepEqual(res, { refused: [], ran: [] });
  assert.deepEqual(lines, []);
});

test('a malformed table prints one line and refuses nothing', () => {
  const dir = repo(undefined, { config: { prePush: { steps: [{ name: 'x' }] } } });
  const { res, lines } = run(dir, ['docs/bad.md']);
  assert.deepEqual(res, { refused: [], ran: [] });
  assert.equal(lines.length, 1);
  assert.match(
    lines[0],
    /^publish: the push table could not be read \(.+\); no publish check ran$/,
  );
});

test('an unparseable config prints the same one line', () => {
  const dir = repo(undefined, { config: '{ not json' });
  const { res, lines } = run(dir, ['docs/bad.md']);
  assert.deepEqual(res, { refused: [], ran: [] });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^publish: the push table could not be read/);
});

test('skipEnv set to 1 skips the row', () => {
  const dir = repo({ skipEnv: 'SKIP_WORD_CHECK' });
  const { res } = run(dir, ['docs/bad.md'], {
    env: { PATH: process.env.PATH, SKIP_WORD_CHECK: '1' },
  });
  assert.deepEqual(res, { refused: [], ran: [] });
});

test('a row with no pattern gets every path', () => {
  const { res } = run(repo({ changed: undefined }), ['other.txt']);
  assert.deepEqual(res.refused, [{ name: 'word-check', code: 3 }]);
});

// A captured set is what the publish will send; the check judged the disk. They must agree.
function rewritingSpawn(dir, rel, text) {
  return () => {
    writeFileSync(join(dir, rel), text);
    return { status: 0, stdout: '', stderr: '' };
  };
}

test('captured bytes that changed on disk while the check ran refuse once', () => {
  const dir = repo();
  const captured = {
    'docs/ok.md': readFileSync(join(dir, 'docs', 'ok.md')),
    'docs/bad.md': readFileSync(join(dir, 'docs', 'bad.md')),
  };
  const spawn = (...a) => {
    writeFileSync(join(dir, 'docs', 'ok.md'), 'changed\n');
    writeFileSync(join(dir, 'docs', 'bad.md'), 'changed\n');
    return { status: 0, stdout: '', stderr: '' };
  };
  const { res, lines } = run(dir, ['docs/ok.md', 'docs/bad.md'], { captured, _spawn: spawn });
  assert.deepEqual(res.refused, [{ name: 'unchanged-bytes', code: null }]);
  assert.ok(
    lines.includes(
      'publish: docs/ok.md changed on disk while it was being checked; run the same command again',
    ),
    lines.join('|'),
  );
});

test('captured bytes that still match on disk do not refuse', () => {
  const dir = repo();
  const captured = { 'docs/ok.md': readFileSync(join(dir, 'docs', 'ok.md')) };
  const { res } = run(dir, ['docs/ok.md'], { captured });
  assert.deepEqual(res.refused, []);
});

test('a captured delete for a file that still exists refuses', () => {
  const dir = repo();
  const { res } = run(dir, ['docs/ok.md'], { captured: { 'docs/ok.md': null } });
  assert.deepEqual(res.refused, [{ name: 'unchanged-bytes', code: null }]);
});

test('no captured argument means no comparison', () => {
  const dir = repo();
  const { res } = run(dir, ['docs/ok.md'], { _spawn: rewritingSpawn(dir, 'docs/ok.md', 'x\n') });
  assert.deepEqual(res.refused, []);
});
