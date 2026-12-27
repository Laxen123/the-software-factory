// New test file justification: name-paired CLI coverage for the new stamp-spend-yes module.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isolatedRepoFactory, runTool } from '../test-helpers/isolated-plan-repo.mjs';
import { readPaidAiKeyYes } from './plan-cost-banner.mjs';

const body =
  '---\nsummary: Spend fixture\nblockedBy: [500]\nblockedReason: plan 500 landing\n---\n\n' +
  '> 🟩 **SEED-WRITE: NO**\n\n> 💰 **Cost forecast:** Cash $0 · Claude $150\n\n' +
  '**Blocked-by:** plan 500 landing\n\n# Spend fixture\n';
const makeRepo = isolatedRepoFactory({
  prefix: 'stamp-spend-yes',
  basename: '1000-Other-spend.md',
  body,
  coordConfig: { operatorSpendCeilingUsd: 100 },
  tools: { stampSpendYes: 'stamp-spend-yes.mjs' },
});
const on = ['--on', '2026-11-29'];

test('stamp-spend-yes previews and stamps a waiting-blocked plan', () => {
  const repo = makeRepo({ startFolder: 'waiting-blocked' });
  try {
    const run = (args) => runTool(repo.dir, ['1000', ...args], repo.stampSpendYes);
    const dry = run([...on, '--dry']);
    assert.equal(dry.code, 0, dry.stderr);
    assert.match(dry.stdout, /spendYesClaude: 150/);
    assert.equal(repo.g('show', `origin/master:${repo.srcRel}`), body);
    const result = run(on);
    assert.equal(result.code, 0, result.stderr);
    repo.g('fetch', '-q', 'origin', 'master');
    const stamped = repo.g('show', `origin/master:${repo.srcRel}`);
    assert.match(stamped, /^spendYesClaude: 150$/m);
    assert.match(stamped, /^spendYesOn: 2026-11-29$/m);
    assert.doesNotMatch(stamped, /^spendYesCash:/m);
    assert.equal(run(on).code, 1);
  } finally {
    repo.cleanup();
  }
});

// plan 8838: the two amounts for a plan's paid runs.
const runIn = (repo, remote, args) => {
  const r = spawnSync(process.execPath, [repo.stampSpendYes, '1000', ...args], {
    cwd: repo.dir,
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_CODE_REMOTE: remote },
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
};
const planOn = (repo) => {
  repo.g('fetch', '-q', 'origin', 'master');
  return repo.g('show', `origin/master:${repo.srcRel}`);
};
const withoutPaidRunYes = (text) => text.replace(/^paidRunYes.*\n/gm, '');

test('paid run amounts: written with the day and nothing else; a new yes replaces the old one whole', () => {
  const repo = makeRepo({ startFolder: 'ready' });
  try {
    const dry = runIn(repo, '', [...on, '--paid-run-usd', '60', '--dry']);
    assert.equal(dry.code, 0, dry.stderr);
    assert.match(dry.stdout, /\$60 from 2026-11-29/);
    assert.equal(planOn(repo), body);

    const first = runIn(repo, '', [...on, '--paid-run-usd', '60', '--paid-run-sek', '400']);
    assert.equal(first.code, 0, first.stderr);
    let text = planOn(repo);
    assert.match(text, /^paidRunYesUsd: 60$/m);
    assert.match(text, /^paidRunYesSek: 400$/m);
    assert.match(text, /^paidRunYesOn: 2026-11-29$/m);
    assert.doesNotMatch(text, /^spendYes/m, 'the forecast above the ceiling is not stamped');
    assert.equal(withoutPaidRunYes(text), body);

    const second = runIn(repo, '', ['--on', '2026-12-01', '--paid-run-usd', '45.39']);
    assert.equal(second.code, 0, second.stderr);
    text = planOn(repo);
    assert.match(text, /^paidRunYesUsd: 45\.39$/m);
    assert.match(text, /^paidRunYesOn: 2026-12-01$/m);
    assert.doesNotMatch(text, /^paidRunYesSek:/m);
    assert.equal(withoutPaidRunYes(text), body);
  } finally {
    repo.cleanup();
  }
});

test('a cloud session may not record paid run amounts; the form without them works there too', () => {
  const repo = makeRepo({ startFolder: 'ready' });
  try {
    for (const amount of [
      ['--paid-run-usd', '60'],
      ['--paid-run-sek', '400'],
    ]) {
      const res = runIn(repo, 'true', [...on, ...amount]);
      assert.equal(res.code, 2, res.stdout);
      assert.match(res.stderr, /never in a cloud session/);
    }
    assert.equal(planOn(repo), body);
    const old = runIn(repo, 'true', on);
    assert.equal(old.code, 0, old.stderr);
    assert.match(planOn(repo), /^spendYesClaude: 150$/m);
    assert.doesNotMatch(planOn(repo), /^paidRunYes/m);
  } finally {
    repo.cleanup();
  }
});

test('paid run amounts that are missing or not a plain number above zero write nothing', () => {
  const repo = makeRepo({ startFolder: 'ready' });
  try {
    for (const amount of [
      ...['0', '-5', 'NaN', 'Infinity', '33abc', '45.391', '1e9', '60+', '1,000', ''].map((bad) => [
        `--paid-run-sek=${bad}`,
      ]),
      ['--paid-run-usd'],
      ['--paid-run-usd', '--dry'],
      ['--paid-run-usd', '60', '--paid-run-sek', '0'],
    ]) {
      const res = runIn(repo, '', [...on, ...amount]);
      assert.equal(res.code, 2, `${amount.join(' ')}: ${res.stdout}`);
    }
    assert.equal(planOn(repo), body);
  } finally {
    repo.cleanup();
  }
});

for (const [folder, args, error] of [
  ['ready', [], /--on/],
  ['ready', ['--on', '2026-02-30'], /--on/],
  ['ready', ['--on', '9999-01-01'], /--on/],
  ['in-progress', on, /in-progress/],
  ['in-progress', [...on, '--paid-run-usd', '60'], /in-progress/],
  ['archive', on, /archive/],
]) {
  test(`stamp-spend-yes refuses ${folder} with ${args.join(' ') || 'no date'}`, () => {
    const repo = makeRepo({ startFolder: folder });
    try {
      const res = runIn(repo, '', args); // local, wherever the test itself runs
      assert.notEqual(res.code, 0);
      assert.match(res.stderr, error);
    } finally {
      repo.cleanup();
    }
  });
}

// plan 8995: the yes for a paid AI key.
const KEY = 'anthropic:ANTHROPIC_API_KEY_HOME';
const TOOL = 'backend/scripts/bill-check/score.ts bills';
const RUN = `args:${'0a'.repeat(16)}`;
const SAID = 'use the home key for this run';
const keyArgs = ['--paid-key', KEY, '--tool', TOOL];
const oneRun = [...keyArgs, '--run', RUN, '--said', SAID];
/** Runs the tool as a session the operator opened, whose transcript holds what they typed. */
const runLocal = (repo, args, extra = {}) => {
  const env = {
    ...process.env,
    CLAUDE_CODE_ENTRYPOINT: 'cli',
    CLAUDE_CODE_SESSION_ID: 'session-1',
  };
  for (const name of ['CLAUDE_CODE_REMOTE', 'CLAUDE_CODE_REMOTE_SESSION_ID', 'CI', 'CODESPACES'])
    delete env[name];
  env.CLAUDE_CONFIG_DIR = join(repo.origin, 'claude');
  const dir = join(env.CLAUDE_CONFIG_DIR, 'projects', 'p');
  mkdirSync(dir, { recursive: true });
  const row = {
    type: 'user',
    promptSource: 'typed',
    sessionId: 'session-1',
    isSidechain: false,
    entrypoint: 'cli',
    timestamp: '2026-12-26T10:00:00.000Z',
    uuid: 'abcdef12',
    message: { content: `Yes, ${SAID}` },
  };
  writeFileSync(join(dir, 'session-1.jsonl'), JSON.stringify(row));
  const r = spawnSync(process.execPath, [repo.stampSpendYes, '1000', ...args], {
    cwd: repo.dir,
    encoding: 'utf8',
    env: { ...env, ...extra },
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
};
const withoutKeyYes = (text) => text.replace(/^paidAiKeyYes.*\n/gm, '');

test('a paid AI key yes: previewed, recorded with its source, replaced whole and revoked', () => {
  const repo = makeRepo({ startFolder: 'ready' });
  try {
    const dry = runLocal(repo, [...oneRun, '--dry']);
    assert.equal(dry.code, 0, dry.stderr);
    assert.match(dry.stdout, /ANTHROPIC_API_KEY_HOME in backend/);
    assert.equal(planOn(repo), body);

    assert.equal(runLocal(repo, oneRun).code, 0);
    const first = readPaidAiKeyYes(planOn(repo)).grant;
    assert.match(first.id, /^1000-[0-9a-f]{16}$/);
    assert.deepEqual([first.names, first.tool, first.run, first.until], [[KEY], TOOL, RUN, null]);
    assert.match(first.source, /message abcdef12: use the home key/);
    assert.equal(withoutKeyYes(planOn(repo)), body, 'no amount and no other field is written');

    const until = '2199-01-01T00:00[Europe/Stockholm]';
    assert.equal(runLocal(repo, [...keyArgs, '--until', until, '--said', SAID]).code, 0);
    const second = readPaidAiKeyYes(planOn(repo)).grant;
    assert.notEqual(second.id, first.id);
    assert.deepEqual([second.run, second.until.utc], [null, '2198-12-31T23:00:00Z']);

    const revoked = runLocal(repo, ['--revoke-paid-key'], { CLAUDE_CODE_REMOTE: 'true' });
    assert.equal(revoked.code, 0, revoked.stderr);
    assert.equal(planOn(repo), body);
    assert.equal(runLocal(repo, ['--revoke-paid-key']).code, 1);
  } finally {
    repo.cleanup();
  }
});

test('a plan in progress takes no paid AI key yes, and gives one up', () => {
  const stamped = body.replace('summary:', 'paidAiKeyYesId: "damaged"\nsummary:');
  const repo = makeRepo({ startFolder: 'in-progress', body: stamped });
  try {
    const res = runLocal(repo, oneRun);
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /in-progress/);
    assert.equal(runLocal(repo, ['--revoke-paid-key']).code, 0);
    assert.equal(planOn(repo), body);
  } finally {
    repo.cleanup();
  }
});

test('a paid AI key yes that is unclear, unproved or mixed with an amount writes nothing', () => {
  const repo = makeRepo({ startFolder: 'ready' });
  try {
    for (const [args, pattern, extra] of [
      [oneRun, /never in a cloud/, { CLAUDE_CODE_REMOTE: 'true' }],
      [oneRun, /nothing shows/, { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }],
      [[...keyArgs, '--run', RUN], /nothing here shows/],
      [[...keyArgs, '--run', RUN, '--said', 'use any key'], /no message/],
      [[...keyArgs, '--said', SAID], /--run or --until/],
      [[...oneRun, '--until', '2199-01-01T00:00[UTC]'], /--run or --until/],
      [[...keyArgs, '--run', 'pilot', '--said', SAID], /args:/],
      [[...keyArgs, '--until', '2199-01-01', '--said', SAID], /zone included/],
      [[...keyArgs, '--until', '2020-01-01T00:00[UTC]', '--said', SAID], /already passed/],
      [['--paid-key', 'home', '--tool', TOOL, '--run', RUN, '--said', SAID], /vendor:ENV_NAME/],
      [['--paid-key', KEY, '--tool', '/etc/x', '--run', RUN, '--said', SAID], /path of the tool/],
      [[...oneRun, '--on', '2026-12-26'], /two separate commands/],
      [[...oneRun, '--paid-run-usd', '5'], /two separate commands/],
      [['--revoke-paid-key', '--said', SAID], /takes only --dry/],
    ]) {
      const res = runLocal(repo, args, extra);
      assert.equal(res.code, 2, `${args.join(' ')}: ${res.stdout}`);
      assert.match(res.stderr, pattern);
    }
    assert.equal(planOn(repo), body);
  } finally {
    repo.cleanup();
  }
});
