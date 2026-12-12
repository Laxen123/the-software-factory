// Justification (writing-tests.md): the name-pair of the new command fetch-origin.mjs (plan 6545).
import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main } from './fetch-origin.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();
const CLI = fileURLToPath(new URL('./fetch-origin.mjs', import.meta.url));

function makeClone() {
  const root = mkdtempSync(join(tmpdir(), 'fetch-origin-'));
  const origin = join(root, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'master', origin]);
  const dir = join(root, 'work');
  execFileSync('git', ['clone', '-q', origin, dir]);
  const g = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
  g('config', 'user.email', 't@t.t');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  writeFileSync(join(dir, 'a.txt'), 'a\n');
  g('add', '-A');
  g('commit', '-qm', 'a');
  g('push', '-q', 'origin', 'master');
  return { root, dir, g, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const clash = () =>
  Object.assign(new Error('Command failed: git fetch origin'), {
    status: 1,
    stderr: "error: cannot lock ref 'refs/remotes/origin/master': is at aaa but expected bbb\n",
  });

function capture(opts) {
  const out = [];
  const err = [];
  const code = main({ sleep: () => {}, ...opts, out: (m) => out.push(m), err: (m) => err.push(m) });
  return { code, out, err };
}

test('CLI against a local bare origin: exit 0, last stdout line is exactly "fetch-origin: ok"', () => {
  const s = makeClone();
  try {
    const r = spawnSync('node', [CLI], { cwd: s.dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const lines = r.stdout.trimEnd().split(/\r?\n/);
    assert.equal(lines.at(-1), 'fetch-origin: ok');
  } finally {
    s.cleanup();
  }
});

test("unreachable origin: non-zero, git's own text shown, no retry line", () => {
  const s = makeClone();
  try {
    s.g('config', 'remote.origin.url', join(s.root, 'does-not-exist.git'));
    const r = capture({ cwd: s.dir });
    assert.notEqual(r.code, 0);
    assert.match(r.err.join('\n'), /does-not-exist|not appear to be a git repository|fatal/i);
    assert.equal(r.err.at(-1), 'fetch-origin: FAILED');
    assert.ok(![...r.out, ...r.err].some((l) => /retry/i.test(l)));
  } finally {
    s.cleanup();
  }
});

test('injected fetch clashes once: exit 0 and "ok after 1 retry" line', () => {
  let n = 0;
  const r = capture({
    runFetch: () => {
      if (n++ === 0) throw clash();
      return '';
    },
  });
  assert.equal(n, 2);
  assert.equal(r.code, 0);
  assert.match(r.out.at(-1), /^fetch-origin: ok after 1 retry/);
});

test("injected fetch clashes twice: non-zero with git's text", () => {
  const r = capture({
    runFetch: () => {
      throw clash();
    },
  });
  assert.notEqual(r.code, 0);
  assert.match(r.err.join('\n'), /cannot lock ref/);
  assert.equal(r.err.at(-1), 'fetch-origin: FAILED');
});
