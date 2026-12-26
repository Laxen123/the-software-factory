// New test file justification: name-paired CLI coverage for the new stamp-spend-yes module.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { isolatedRepoFactory, runTool } from '../test-helpers/isolated-plan-repo.mjs';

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
      const res = runTool(repo.dir, ['1000', ...args], repo.stampSpendYes);
      assert.notEqual(res.code, 0);
      assert.match(res.stderr, error);
    } finally {
      repo.cleanup();
    }
  });
}
