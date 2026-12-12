import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
// name-pair of a genuinely new module (plan 6520): the run log writer and reader, tested through
// the CLI's front door against a real bare origin.
import { test } from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';
import { coordWrite } from './coord-git.mjs';
import { RUN_LOGS_REF, buildRunLog, writeRunLog } from './run-log.mjs';
import { coordRef } from './coord-refs.mjs';

const mkdtempSync = trackedMkdtempSync();
const CLI = fileURLToPath(new URL('./run-log.mjs', import.meta.url));

// Plan 7217: the full local fixture suite took 9.1 s; allow 30 s per child on slower runners.
const FIXTURE_TIMEOUT_MS = 30_000;
const git = (cwd, args) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: FIXTURE_TIMEOUT_MS,
  }).trim();

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'run-log-'));
  const origin = join(root, 'origin.git');
  const clone = join(root, 'clone');
  git(root, ['init', '--bare', origin]);
  git(root, ['clone', origin, clone]);
  git(clone, ['config', 'user.name', 'Run Log Test']);
  git(clone, ['config', 'user.email', 'runlog@example.test']);
  git(clone, ['-c', 'core.hooksPath=/dev/null', 'commit', '--allow-empty', '-m', 'initial']);
  const summary = join(root, 'summary.md');
  writeFileSync(summary, 'demo summary line\nsecond line\n');
  return { root, origin, clone, summary };
}

const cli = (cwd, args, env = {}) => {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: FIXTURE_TIMEOUT_MS,
    env: { ...process.env, CLAUDE_CODE_REMOTE_SESSION_ID: '', ...env },
  });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
};

const write = (f, extra = [], env) =>
  cli(
    f.clone,
    ['write', '--routine', 'demo', '--subject', 'demo run', '--file', f.summary, ...extra],
    env,
  );

test('ref name comes from coordRef', () => {
  assert.equal(RUN_LOGS_REF, coordRef('run-logs'));
});

test('write creates the ref with one file; a second write keeps the first; list and read return them', () => {
  const f = fixture();
  try {
    const head = git(f.clone, ['rev-parse', 'HEAD']);
    const a = write(f, [], { CLAUDE_CODE_REMOTE_SESSION_ID: 'session-aaa' });
    assert.equal(a.code, 0);
    assert.match(
      a.out,
      /^RUN-LOG: written logs\/\d{4}-\d{2}-\d{2}\/\d{6}Z-demo-session-aaa-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/,
    );
    const b = write(f, [], { CLAUDE_CODE_REMOTE_SESSION_ID: 'session-bbb' });
    assert.equal(b.code, 0);
    assert.match(b.out, /^RUN-LOG: written /);
    const files = git(f.origin, ['ls-tree', '-r', '--name-only', RUN_LOGS_REF]).split('\n');
    assert.equal(files.length, 2);
    assert.equal(git(f.clone, ['rev-parse', 'HEAD']), head);

    const listed = cli(f.clone, ['list', '--routine', 'demo']);
    assert.equal(listed.code, 0);
    const rows = listed.out.split('\n');
    assert.equal(rows.length, 2);
    assert.match(rows[0], /\tdemo\tdemo run\tsession-aaa\tlogs\//);
    assert.equal(cli(f.clone, ['list', '--routine', 'other']).out, 'RUN-LOG: no run logs yet');

    const read = cli(f.clone, ['read', 'session-bbb']);
    assert.equal(read.code, 0);
    assert.match(read.out, /^# demo run/);
    assert.match(read.out, /demo summary line\nsecond line/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('a clone on a named branch can write', () => {
  const f = fixture();
  try {
    git(f.clone, ['checkout', '-b', 'harness/some-branch']);
    assert.match(write(f).out, /^RUN-LOG: written /);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('an unreachable origin, a missing --file and a missing --routine print not written and exit 0', () => {
  const f = fixture();
  try {
    const missingFile = cli(f.clone, ['write', '--routine', 'demo', '--subject', 'demo run']);
    assert.equal(missingFile.code, 0);
    assert.match(missingFile.out, /^RUN-LOG: not written \(.+\)$/);
    const noRoutine = cli(f.clone, ['write', '--subject', 'x', '--file', f.summary]);
    assert.equal(noRoutine.code, 0);
    assert.match(noRoutine.out, /^RUN-LOG: not written/);
    git(f.clone, ['remote', 'set-url', 'origin', join(f.root, 'does-not-exist.git')]);
    const unreachable = write(f);
    assert.equal(unreachable.code, 0);
    assert.match(unreachable.out, /^RUN-LOG: not written \(.+\)$/);
    assert.equal(unreachable.out.split('\n').length, 1);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('list on an origin with no log ref says so and exits 0; a failed fetch exits 1', () => {
  const f = fixture();
  try {
    const none = cli(f.clone, ['list']);
    assert.equal(none.code, 0);
    assert.equal(none.out, 'RUN-LOG: no run logs yet');
    git(f.clone, ['remote', 'set-url', 'origin', join(f.root, 'does-not-exist.git')]);
    assert.equal(cli(f.clone, ['list']).code, 1);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('an unparseable file is listed as unreadable and skipped, never a crash', () => {
  const f = fixture();
  try {
    assert.match(write(f).out, /^RUN-LOG: written /);
    const day = new Date().toISOString().slice(0, 10);
    coordWrite(f.clone, {
      ref: 'coord/run-logs',
      preserveFormatting: true,
      message: 'test: add a broken log',
      tool: 'run-log-test',
      mutate: () => ({ [`logs/${day}/000000Z-demo-broken.json`]: 'not json{' }),
    });
    const listed = cli(f.clone, ['list']);
    assert.equal(listed.code, 0);
    const rows = listed.out.split('\n');
    assert.equal(rows.length, 2);
    assert.match(rows[0], /^unreadable\tlogs\/.+-demo-broken\.json$/);
    assert.match(rows[1], /\tdemo\tdemo run\t/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('the record holds the account uuid and never an address from the environment', () => {
  const f = fixture();
  try {
    const res = write(f, [], {
      CLAUDE_CODE_ACCOUNT_UUID: 'uuid-1234',
      CLAUDE_CODE_USER_EMAIL: 'someone@example.test',
      CLAUDE_CODE_REMOTE_SESSION_ID: 'session-ccc',
    });
    const path = res.out.replace('RUN-LOG: written ', '');
    const record = git(f.origin, ['show', `${RUN_LOGS_REF}:${path}`]);
    assert.ok(!record.includes('@'));
    const parsed = JSON.parse(record);
    assert.equal(parsed.accountUuid, 'uuid-1234');
    assert.equal(parsed.sessionId, 'session-ccc');
    assert.equal(parsed.schemaVersion, 1);
    assert.equal(parsed.routine, 'demo');
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('two writes from one session and routine in the same second land on different paths', () => {
  const now = new Date('2026-11-22T10:00:00Z');
  const env = { CLAUDE_CODE_REMOTE_SESSION_ID: 'session-same' };
  const args = { routine: 'demo', subject: 'demo run', summary: 'x' };
  const a = buildRunLog(args, env, now);
  const b = buildRunLog(args, env, now);
  assert.notEqual(a.path, b.path);
  assert.match(
    a.path,
    /^logs\/2026-11-22\/100000Z-demo-session-same-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/,
  );
});

// A write with a pinned clock and its own summary text, through the module's front door.
function writeAt(f, session, iso, text) {
  writeFileSync(f.summary, text);
  const res = writeRunLog(
    { routine: 'demo', subject: 'demo run', file: f.summary },
    { cwd: f.clone, env: { CLAUDE_CODE_REMOTE_SESSION_ID: session }, now: new Date(iso) },
  );
  assert.equal(res.ok, true, res.reason);
  return res.path;
}

test('read by session id returns the newest record of that session, even within one second', () => {
  const f = fixture();
  try {
    for (let i = 0; i < 6; i++)
      writeAt(f, 'session-same', `2026-11-22T10:00:00.${i}00Z`, `run number ${i}`);
    const read = cli(f.clone, ['read', 'session-same']);
    assert.equal(read.code, 0);
    assert.match(read.out, /run number 5$/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('a session id that ends another session id does not match it; an exact path still reads', () => {
  const f = fixture();
  try {
    const own = writeAt(f, 'sess', '2026-11-22T10:00:00Z', 'own run');
    writeAt(f, 'other-sess', '2026-11-22T10:00:05Z', 'other run');
    writeAt(f, 'sess-extra', '2026-11-22T10:00:09Z', 'extra run');
    assert.match(cli(f.clone, ['read', 'sess']).out, /own run$/);
    assert.match(cli(f.clone, ['read', own]).out, /own run$/);
    assert.equal(cli(f.clone, ['read', 'ess']).code, 1);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('read prefers the exact session id over one that only sanitises alike; a sanitised-only hit on two ids is ambiguous', () => {
  const f = fixture();
  try {
    writeAt(f, 'Session-A', '2026-11-22T10:00:00Z', 'upper run');
    writeAt(f, 'session-a', '2026-11-22T10:00:05Z', 'lower run');
    writeAt(f, 'abc-def', '2026-11-22T10:00:10Z', 'dash run');
    writeAt(f, 'abc/def', '2026-11-22T10:00:15Z', 'slash run');
    writeAt(f, 'Xy/z', '2026-11-22T10:00:20Z', 'first xy');
    writeAt(f, 'xy-z', '2026-11-22T10:00:25Z', 'second xy');
    assert.match(cli(f.clone, ['read', 'Session-A']).out, /upper run$/);
    assert.match(cli(f.clone, ['read', 'session-a']).out, /lower run$/);
    assert.match(cli(f.clone, ['read', 'abc-def']).out, /dash run$/);
    const amb = cli(f.clone, ['read', 'XY-Z']);
    assert.equal(amb.code, 1);
    assert.match(amb.out, /ambiguous/);
    assert.equal(amb.out.split('\n').length, 1);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('read prints the results JSON after the summary and list keeps its five columns', () => {
  const f = fixture();
  try {
    const path = join(f.root, 'results.json');
    const sha = git(f.clone, ['rev-parse', 'HEAD']);
    const results = {
      testedSha: sha,
      recheckedSha: null,
      steps: [{ step: 'STEP 1', suite: 'vitest-backend', sha, ranToEnd: true, unrun: [], red: [] }],
    };
    writeFileSync(path, JSON.stringify(results));
    const written = write(f, ['--results', path]);
    assert.equal(written.code, 0);
    assert.match(written.out, /^RUN-LOG: written /);
    const logPath = written.out.slice('RUN-LOG: written '.length);
    const read = cli(f.clone, ['read', logPath]);
    assert.equal(read.code, 0);
    const [summary, json] = read.out.split('\nresults:\n');
    assert.match(summary, /demo summary line\nsecond line/);
    assert.deepEqual(JSON.parse(json), results);
    assert.equal(cli(f.clone, ['list']).out.split('\t').length, 5);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

for (const kind of ['malformed', 'missing']) {
  test(`write drops ${kind} results and still writes the summary`, () => {
    const f = fixture();
    try {
      const path = join(f.root, 'results.json');
      if (kind === 'malformed') writeFileSync(path, '{invalid');
      const written = write(f, ['--results', path]);
      assert.equal(written.code, 0);
      const [warning, success] = written.out.split('\n');
      assert.match(warning, /^RUN-LOG: results dropped \(.+\)$/);
      assert.match(success, /^RUN-LOG: written /);
      assert.equal(written.out.split('\n').length, 2);
      const read = cli(f.clone, ['read', success.slice('RUN-LOG: written '.length)]);
      assert.equal(read.code, 0);
      assert.match(read.out, /demo summary line\nsecond line/);
      assert.doesNotMatch(read.out, /^results:/m);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });
}
