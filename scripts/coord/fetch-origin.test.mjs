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
import { historyState } from './cloud-history.mjs';
import { CLOUD_ENV, PLANS, cloudClone } from '../test-helpers/cloud-clone-fixture.mjs';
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

// ── the cloud modes (plan 9066) ────────────────────────────────────────────────────────
const cloud = (s, mode, over = {}) =>
  capture({ argv: [mode], cwd: s.dir, env: CLOUD_ENV, host: 'cloud-box', ...over });
const remoteRefs = (s) =>
  s.g('for-each-ref', '--format=%(refname)', 'refs/remotes/origin/').trim().split('\n');

test('--cloud-history: whole master history and the plans tip, no other branch, nothing checked out', () => {
  const s = cloudClone();
  try {
    const tip = s.advance();
    const before = s.checkout();
    const r = cloud(s, '--cloud-history');
    assert.equal(r.code, 0, [...r.out, ...r.err].join('\n'));
    assert.equal(r.out.at(-1), 'fetch-origin: ok');
    assert.deepEqual(historyState(s.dir), {
      ...{ state: 'complete', tip, commits: 6, cutting: 0, elsewhere: 0 },
    });
    assert.deepEqual(
      remoteRefs(s).filter((ref) => ref !== 'refs/remotes/origin/HEAD'),
      [PLANS, 'refs/remotes/origin/master'],
    );
    assert.deepEqual(s.missing(`${PLANS}^{tree}`), []);
    assert.equal(s.checkout(), before);
  } finally {
    s.cleanup();
  }
});

test('--cloud-tips: moves the two tips later in the run and never downloads history', () => {
  const s = cloudClone();
  const noHistory = { history: { fullFetch: () => assert.fail('history downloaded') } };
  try {
    assert.equal(cloud(s, '--cloud-history').code, 0);
    const tip = s.advance();
    const r = cloud(s, '--cloud-tips', noHistory);
    assert.equal(r.code, 0, r.err.join('\n'));
    assert.equal(s.g('rev-parse', 'origin/master').trim(), tip);
    assert.ok(![...r.out, ...r.err].some((l) => /REPAIRED|full fetch/.test(l)));
    // A second --cloud-history in the same run is warm too.
    assert.equal(cloud(s, '--cloud-history', noHistory).code, 0);
  } finally {
    s.cleanup();
  }
});

test('--cloud-tips on a clone whose history was never prepared fails instead of claiming it', () => {
  const s = cloudClone();
  try {
    const r = cloud(s, '--cloud-tips');
    assert.equal(r.code, 1);
    assert.match(r.err.join('\n'), /not proved complete/);
    assert.equal(r.err.at(-1), 'fetch-origin: FAILED');
  } finally {
    s.cleanup();
  }
});

test('master moving while the history comes down: the tip that is used is the one that is proved', () => {
  const s = cloudClone();
  try {
    let moved = '';
    const fullFetch = ({ ref }) => {
      s.g(
        ...['--shallow-file', '', 'fetch', '-q', '--refetch', '--filter=blob:none', '--refmap='],
        ...['--no-tags', 'origin', `+refs/heads/master:${ref}`],
      );
      moved = s.advance('moved');
    };
    const r = cloud(s, '--cloud-history', { history: { fullFetch } });
    assert.equal(r.code, 0, r.err.join('\n'));
    assert.equal(historyState(s.dir).tip, moved);
    assert.ok(r.out.some((l) => l.includes(`origin/master ${moved} has its complete history`)));
  } finally {
    s.cleanup();
  }
});

test('--cloud-history retries one ref clash on the tips and reports it', () => {
  const s = cloudClone();
  try {
    let n = 0;
    const r = cloud(s, '--cloud-history', {
      runFetch: () => {
        if (n++ === 0) throw clash();
        s.g('fetch', '-q', 'origin', '+refs/heads/master:refs/remotes/origin/master');
      },
    });
    assert.equal(n, 2);
    assert.equal(r.code, 0, r.err.join('\n'));
    assert.match(r.out.at(-1), /^fetch-origin: ok after 1 retry/);
  } finally {
    s.cleanup();
  }
});

test('--cloud-history stops with a non-zero exit when the history, or the tip fetch, fails', () => {
  const boom = () => {
    throw Object.assign(new Error('no network'), { status: 128, stderr: 'fatal: no network\n' });
  };
  for (const over of [
    { history: { fullFetch: boom, deepenFetch: boom }, runFetch: () => assert.fail('went on') },
    { runFetch: boom },
  ]) {
    const s = cloudClone();
    try {
      const r = cloud(s, '--cloud-history', over);
      assert.notEqual(r.code, 0);
      assert.match(r.err.join('\n'), /no network/);
      assert.equal(r.err.at(-1), 'fetch-origin: FAILED');
      assert.ok(!r.out.includes('fetch-origin: ok'));
    } finally {
      s.cleanup();
    }
  }
});

test('the cloud modes refuse without the cloud signal and on a listed operator machine', () => {
  const s = cloudClone();
  try {
    writeFileSync(join(s.dir, 'coord.config.json'), '{"localHostDenylist":["build-host-01"]}');
    const refs = remoteRefs(s);
    for (const over of [{ env: {} }, { host: 'BUILD-HOST-01' }])
      for (const mode of ['--cloud-history', '--cloud-tips']) {
        const r = cloud(s, mode, over);
        assert.equal(r.code, 2);
        assert.match(r.err.join('\n'), /REFUSED/);
      }
    assert.deepEqual(remoteRefs(s), refs);
    assert.equal(cloud(s, '--cloud').code, 2, 'an unknown flag is usage, never the plain fetch');
  } finally {
    s.cleanup();
  }
});

test('--before-checkout: exit 3 for uncommitted work or an unlanded local master, with nothing replaced', () => {
  const s = cloudClone();
  const guarded = () =>
    capture({
      argv: ['--cloud-history', '--before-checkout'],
      cwd: s.dir,
      env: CLOUD_ENV,
      host: 'cloud-box',
    });
  try {
    s.advance();
    assert.equal(guarded().code, 0, 'a clean master that is only behind is safe to replace');
    writeFileSync(join(s.dir, 'mine.txt'), 'mine\n');
    let r = guarded();
    assert.equal(r.code, 3);
    assert.match(r.err.join('\n'), /uncommitted changes[^]*mine\.txt/);
    s.g('add', '-A');
    s.g('commit', '-qm', 'mine');
    const own = s.g('rev-parse', 'master').trim();
    s.g('checkout', '-q', '-b', 'claude/elsewhere', 'origin/master');
    r = guarded();
    assert.equal(r.code, 3);
    assert.match(r.err.join('\n'), /1 commit\(s\) that are not on origin/);
    assert.equal(s.g('rev-parse', 'master').trim(), own);
    assert.ok(!r.out.includes('fetch-origin: ok'));
    assert.equal(capture({ argv: ['--cloud-tips', '--before-checkout'], cwd: s.dir }).code, 2);
  } finally {
    s.cleanup();
  }
});
