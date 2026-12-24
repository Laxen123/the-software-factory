// New test file justification (plan 6673): the new date-status command's name-paired test;
// it drives the real CLI (table, --json, --promote, --dry-run) against an isolated plan repo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isolatedRepoFactory } from '../test-helpers/isolated-plan-repo.mjs';
import { pushTestClaim } from './move-plan-test-support.mjs';
// front-door-ok: A6 proves the promoted body still round-trips through the heartbeat writer the land calls via its container
import { stampHeartbeatRun, readWaitingDate } from './plan-body-state.mjs';

const TODAY = '2026-11-25';
const BANNERS = '> 🟩 **SEED-WRITE: NO** — test.\n\n> 💰 **Cost forecast:** $0 — no LLM spend.\n\n';
const plan = ({ fm = '', dateLine = '**Trip-date:** 2026-11-20', banners = BANNERS, title }) =>
  `---\nsummary: x\n${fm}---\n\n${banners}${dateLine}\n\n# ${title}\n`;

const makeRepo = isolatedRepoFactory({
  prefix: 'datestatus',
  basename: '050-Infra-due-clean.md',
  body: plan({ title: 'due clean' }),
  tools: { dateStatus: 'date-status.mjs' },
  // plan 6860 A2: the epic-key switch is ON, so every due keyless plan below proves date promotion never
  // judges the key.
  coordConfig: {
    requireEpicKey: true,
    // plan 8627: ON, so the park of 052 proves date promotion writes the three lines.
    requireWhySection: true,
    operatorLaneJudge: { mode: 'refuse', model: 'sonnet', timeoutMs: 60000 },
  },
});

function addPlan(repo, folder, basename, body) {
  const rel = `docs/superpowers/plans/${folder}/${basename}`;
  mkdirSync(join(repo.dir, `docs/superpowers/plans/${folder}`), { recursive: true });
  writeFileSync(join(repo.dir, rel), body);
  repo.g('add', rel);
}
function seedFixture(repo) {
  const d = 'waiting-date';
  addPlan(repo, d, '051-Infra-due-stub.md', plan({ fm: 'stage: stub\n', title: 'due stub' }));
  addPlan(
    repo,
    d,
    '052-Infra-due-gated.md',
    plan({ banners: '> 🟩 **SEED-WRITE: NO** — test.\n\n', title: 'due gated' }),
  );
  addPlan(
    repo,
    d,
    '053-Infra-not-due.md',
    plan({ dateLine: '**Trip-date:** 2026-12-30', title: 'not due' }),
  );
  addPlan(
    repo,
    d,
    '054-Infra-unreadable.md',
    plan({ dateLine: 'calendar — someday', title: 'unreadable' }),
  );
  addPlan(
    repo,
    d,
    '055-Infra-heartbeat.md',
    plan({ fm: 'heartbeat: 7\n', dateLine: '**Trip-date:** 2026-11-24', title: 'heartbeat' }),
  );
  repo.g('commit', '-qm', 'fixture plans');
  repo.g('push', '-q', 'origin', 'master');
}
// A move publishes to origin/master (the working tree of the fixture is not rewritten).
const folderOf = (repo, basename) => {
  repo.g('fetch', '-q', 'origin', 'master');
  const tree = repo.g('ls-tree', '-r', '--name-only', 'origin/master').split('\n');
  const hit = tree.find((p) => p.endsWith(`/${basename}`) && p.includes('docs/superpowers/plans/'));
  return hit ? hit.split('/')[3] : null;
};
const readFromOrigin = (repo, folder, basename) =>
  repo.g('show', `origin/master:docs/superpowers/plans/${folder}/${basename}`);
function run(repo, args, env = {}) {
  const r = spawnSync(process.execPath, [repo.dateStatus, ...args, '--today', TODAY], {
    cwd: repo.dir,
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_CODE_SESSION_ID: 'aaaaaaaa-1111-2222-3333-444444444444', ...env },
  });
  return { code: r.status ?? 1, stdout: r.stdout || '', stderr: r.stderr || '' };
}

test('table mode lists every waiting-date plan once with due / not-due / unreadable, exit 0', () => {
  const repo = makeRepo({ startFolder: 'waiting-date' });
  try {
    seedFixture(repo);
    const res = run(repo, ['--json']);
    assert.equal(res.code, 0, res.stderr);
    const rows = JSON.parse(res.stdout).rows;
    const by = Object.fromEntries(rows.map((r) => [r.id, r.status]));
    assert.deepEqual(by, {
      '050': 'due',
      '051': 'due',
      '052': 'due',
      '053': 'not-due',
      '054': 'unreadable',
      '055': 'due',
    });
    assert.equal(rows.length, 6);
    const table = run(repo, []);
    assert.equal(table.code, 0);
    assert.match(table.stdout, /053 +not-due +2026-12-30/);
  } finally {
    repo.cleanup();
  }
});

test('--promote routes each due plan, leaves the rest, and a second run moves nothing', () => {
  const repo = makeRepo({ startFolder: 'waiting-date' });
  try {
    seedFixture(repo);
    const stubJudge = join(repo.dir, 'judge-marker-stub.mjs');
    const marker = join(repo.dir, 'judge-ran.txt');
    writeFileSync(
      stubJudge,
      `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'ran');\n`,
    );
    const res = run(repo, ['--promote'], { COORD_OPERATOR_LANE_JUDGE_CMD: stubJudge });
    assert.equal(res.code, 0, `${res.stdout}\n${res.stderr}`);
    assert.equal(folderOf(repo, '050-Infra-due-clean.md'), 'ready');
    // plan 6860 A2: a keyless plan moved, with the epic-key switch on (outcome `moved`, no FAILED/SKIPPED).
    assert.match(res.stdout, /^050 .*: waiting-date -> ready/m);
    assert.doesNotMatch(res.stdout, /(FAILED|SKIPPED) 050/);
    assert.equal(folderOf(repo, '051-Infra-due-stub.md'), 'pending-approval');
    assert.equal(folderOf(repo, '052-Infra-due-gated.md'), 'waiting-operator');
    assert.equal(folderOf(repo, '055-Infra-heartbeat.md'), 'ready');
    assert.equal(folderOf(repo, '053-Infra-not-due.md'), 'waiting-date');
    assert.equal(folderOf(repo, '054-Infra-unreadable.md'), 'waiting-date');
    const gated = readFromOrigin(repo, 'waiting-operator', '052-Infra-due-gated.md');
    // 8627: the park passed the three-lines gate and left all three filled.
    assert.match(
      gated,
      /## Why this waits for you\n\n\*\*Why it is yours:\*\* .{10,}\n\n\*\*What you do:\*\* .{10,}\n\n\*\*What happens then:\*\* .{10,}/,
    );
    assert.match(
      gated,
      /^\*\*Blocked-by:\*\* \[axis: manual\] .*Cost forecast banner.*\(date reached 2026-11-20\)/m,
    );
    assert.match(gated, /^unblock: manual$/m);
    assert.ok(!existsSync(marker), 'no operator-lane judge runs on the park');
    assert.match(res.stdout, /UNREADABLE 054/);

    // A6: the promoted heartbeat keeps its Trip-date line and the writer can re-date it.
    const hb = readFromOrigin(repo, 'ready', '055-Infra-heartbeat.md');
    assert.match(hb, /^\*\*Trip-date:\*\* 2026-11-24/m);
    const next = stampHeartbeatRun(hb, { runDate: TODAY, nextDate: '2026-12-02', sessionN: '1' });
    assert.equal(readWaitingDate(next)?.date, '2026-12-02');

    repo.g('fetch', '-q', 'origin', 'master');
    const before = repo.g('rev-parse', 'origin/master').trim();
    const again = run(repo, ['--promote']);
    assert.equal(again.code, 0, again.stderr);
    assert.match(again.stdout, /no due waiting-date\/ plans/);
    repo.g('fetch', '-q', 'origin', 'master');
    assert.equal(repo.g('rev-parse', 'origin/master').trim(), before, 'second run writes nothing');
  } finally {
    repo.cleanup();
  }
});

test('--dry-run prints the same routes and leaves the store untouched', () => {
  const repo = makeRepo({ startFolder: 'waiting-date' });
  try {
    seedFixture(repo);
    const head = repo.g('rev-parse', 'HEAD').trim();
    const dry = run(repo, ['--promote', '--dry-run']);
    assert.equal(dry.code, 0, dry.stderr);
    assert.match(dry.stdout, /\[dry\] 050 .*waiting-date -> ready/);
    assert.match(dry.stdout, /\[dry\] 051 .*waiting-date -> pending-approval/);
    assert.match(dry.stdout, /\[dry\] 052 .*waiting-date -> waiting-operator/);
    assert.equal(repo.g('rev-parse', 'HEAD').trim(), head);
    repo.g('fetch', '-q', 'origin', 'master');
    assert.equal(repo.g('rev-parse', 'origin/master').trim(), head);
    assert.equal(repo.g('status', '--porcelain', '--untracked-files=no').trim(), '');
    assert.equal(folderOf(repo, '050-Infra-due-clean.md'), 'waiting-date');
  } finally {
    repo.cleanup();
  }
});

test('a plan claimed by another session is skipped and named, not forced', () => {
  const repo = makeRepo({ startFolder: 'waiting-date' });
  try {
    seedFixture(repo);
    pushTestClaim(repo, 'ffffffff-0000-0000-0000-000000000000'); // claims plan 050
    const res = run(repo, ['--promote']);
    assert.equal(res.code, 0, `${res.stdout}\n${res.stderr}`);
    assert.match(res.stdout, /SKIPPED 050 .*claimed by another session/);
    assert.equal(folderOf(repo, '050-Infra-due-clean.md'), 'waiting-date');
    assert.equal(folderOf(repo, '051-Infra-due-stub.md'), 'pending-approval');
  } finally {
    repo.cleanup();
  }
});

// Review round 1 (plan 6673): --today must name a real calendar day; an impossible one sorts
// after every real date and would make every waiting-date/ plan read as due.
test('--today refuses an impossible calendar day', () => {
  const repo = makeRepo();
  for (const bad of ['2026-99-99', '2026-02-30']) {
    const r = spawnSync(
      process.execPath,
      [repo.dateStatus, '--promote', '--dry-run', '--today', bad],
      {
        cwd: repo.dir,
        encoding: 'utf8',
      },
    );
    assert.equal(r.status, 2, `${bad}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /real calendar day/);
  }
});

// Review round 1 (plan 6673): the pre-move re-read uses a fresh store snapshot, so a plan
// re-dated into the future after the lane was listed is skipped, not moved early.
test('--promote re-reads each due plan from a fresh snapshot before moving it', async () => {
  const { promoteDue } = await import('./date-status.mjs');
  const rel = 'docs/superpowers/plans/waiting-date/060-Infra-redated.md';
  const fakeIo = (text) => ({
    list: () => [rel],
    read: (p) => (p === rel ? text : null),
  });
  const listed = fakeIo(plan({ dateLine: '**Trip-date:** 2026-11-20', title: 'redated' }));
  const fresh = fakeIo(plan({ dateLine: '**Trip-date:** 2026-12-20', title: 'redated' }));
  const moves = [];
  const results = promoteDue({
    io: listed,
    freshIo: () => fresh,
    today: TODAY,
    move: (args) => (moves.push(args), { code: 0, stdout: '', stderr: '' }),
  });
  assert.equal(moves.length, 0);
  assert.equal(results.length, 1);
  assert.equal(results[0].outcome, 'skipped');
});

test('a due cloud plan with a covering Claude yes routes to ready', async () => {
  // front-door-ok: plan 7049 Task 5 pins routeRow's spend-yes routing directly; the release path itself is close-out and date-status --promote, covered elsewhere
  const { routeRow } = await import('./date-status.mjs');
  const repo = makeRepo({ coordConfig: { operatorSpendCeilingUsd: 100 } });
  try {
    const body = plan({
      fm: 'cloudExec: true\nspendYesClaude: 150\n',
      banners: BANNERS.replace('$0 — no LLM spend.', 'Cash $0 · Claude $150'),
      title: 'Due with spend yes',
    });
    const route = routeRow({ id: '050', basename: '050-Infra-due-clean.md' }, body, {
      repoRoot: repo.dir,
    });
    assert.equal(route.to, 'ready');
  } finally {
    repo.cleanup();
  }
});
