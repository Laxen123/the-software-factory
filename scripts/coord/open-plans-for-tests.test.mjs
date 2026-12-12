import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
// plan 4392 T-D1. New test file because open-plans-for-tests.mjs is a genuinely new module.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { run, planMarkerValues } from './open-plans-for-tests.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();

const REPLAY = 'backend/tests/price-resolver.test.ts';
const P = 'docs/superpowers/plans/';

// Plan 6999: every non-recipe key must name a file in the read's tree, so a fixture writes an
// empty file at each key path it looks up.
function touch(root, paths) {
  for (const rel of paths) {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), '');
  }
}

function sh(cwd, args, date) {
  const r = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
      ...(date ? { GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } : {}),
    },
  });
  assert.equal(r.status, 0, r.stderr);
}

test('integration: archives are mentions only, even for a plan archived in the last hour', () => {
  const root = mkdtempSync(join(tmpdir(), 'open-plans-'));
  sh(root, ['init', '-q']);
  const add = (rel, body, date) => {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), body);
    sh(root, ['add', '.']);
    sh(root, ['commit', '-q', '-m', rel], date);
  };
  add(
    `${P}in-progress/4654-Infra-live.md`,
    `<!-- owns-red: vitest-backend:${REPLAY} -->`,
    '2026-10-09T10:00:00Z',
  );
  add(`${P}archive/4000-Old-done.md`, REPLAY, '2026-09-01T10:00:00Z');
  const archivedOnly = 'backend/tests/still-red.test.ts';
  touch(root, [REPLAY, archivedOnly, 'backend/tests/unowned.test.ts']);
  add(`${P}archive/4601-Fresh-done.md`, `${REPLAY}\n${archivedOnly}`, new Date().toISOString());
  const lines = [];
  const code = run(['--ref', 'HEAD', '--repo', root, REPLAY], { out: (l) => lines.push(l) });
  assert.equal(code, 0);
  assert.deepEqual(lines, [
    '4654 in-progress Infra-live',
    'mentions (not cover):',
    '4000 archive Old-done',
    '4601 archive Fresh-done',
  ]);
  const archivedLines = [];
  assert.equal(
    run(['--ref', 'HEAD', '--repo', root, archivedOnly], { out: (l) => archivedLines.push(l) }),
    1,
  );
  assert.deepEqual(archivedLines, ['mentions (not cover):', '4601 archive Fresh-done']);
  assert.equal(
    run(['--ref', 'HEAD', '--repo', root, 'backend/tests/unowned.test.ts'], { out: () => {} }),
    1,
    'an existing file with no owner and no mention',
  );
  assert.equal(
    run(['--ref', 'HEAD', '--repo', root, 'nope/none.test.ts'], { out: () => {}, err: () => {} }),
    2,
    'no such file: an unknown key, never a silent no-owner exit (plan 6999)',
  );
  assert.equal(run([], { err: () => {} }), 2);
  assert.equal(run(['--bogus', 'x'], { err: () => {} }), 2);
});

test('declared owners and mentions through the lookup front door', () => {
  const root = mkdtempSync(join(tmpdir(), 'red-owners-'));
  sh(root, ['init', '-q']);
  const plans = [
    ['waiting-grill/4800-Infra-design.md', 'backend/tests/grill.test.ts'],
    ['ready/4801-Infra-fix.md', '<!-- owns-red: vitest-backend:backend/tests/ready.test.ts -->'],
    ['pending-approval/4802-Infra-stub.md', '<!-- owns-red: pytest:backend/scripts/pending.py -->'],
    ['waiting-blocked/4803-Infra-wait.md', '<!-- owns-red: battery:scripts/blocked.test.mjs -->'],
    ['in-progress/4804-Infra-mention.md', 'scripts/mention.test.mjs'],
    ['ready/4805-Infra-other.md', '<!-- owns-red: battery:scripts/xfoo.test.ts -->'],
    ['ready/4806-Infra-recipe.md', '<!-- owns-red: recipe:home.page -->'],
    ['ready/4807-Infra-check.md', '<!-- owns-red: check:scripts/check.mjs -->'],
    ['ready/4808-Infra-bare.md', '<!-- owns-red: backend/tests/bare.test.ts -->'],
  ];
  for (const [path, body] of plans) {
    mkdirSync(join(root, P, path, '..'), { recursive: true });
    writeFileSync(join(root, P, path), body);
  }
  touch(root, [
    'backend/tests/grill.test.ts',
    'backend/tests/ready.test.ts',
    'backend/tests/bare.test.ts',
    'backend/scripts/pending.py',
    'scripts/blocked.test.mjs',
    'scripts/mention.test.mjs',
    'scripts/check.mjs',
    'scripts/foo.test.ts',
    'foo.test.ts',
    'home.page',
  ]);
  sh(root, ['add', '.']);
  sh(root, ['commit', '-qm', 'plans']);
  const lookup = (key) => {
    const lines = [];
    const code = run(['--ref', 'HEAD', '--repo', root, key], { out: (l) => lines.push(l) });
    return { code, lines };
  };
  for (const [key, id] of [
    ['backend/tests/grill.test.ts', '4800'],
    ['battery:scripts/blocked.test.mjs', '4803'],
    ['scripts/mention.test.mjs', '4804'],
  ]) {
    const r = lookup(key);
    assert.equal(r.code, 1, key);
    assert.equal(r.lines[0], 'mentions (not cover):');
    assert.ok(r.lines[1].startsWith(id + ' '));
  }
  for (const key of [
    'vitest-backend:backend/tests/ready.test.ts',
    'backend/tests/ready.test.ts',
    'vitest-backend:backend/tests/ready.test.ts::named case',
    'vitest-backend:backend/tests/ready.test.ts > named case',
    'vitest-backend:backend\\tests\\ready.test.ts',
    'pytest:backend/scripts/pending.py::test_case',
    'recipe:home.page',
    'check:scripts/check.mjs',
  ]) {
    assert.equal(lookup(key).code, 0, key);
    assert.ok(!lookup(key).lines.includes('mentions (not cover):'), key);
  }
  assert.equal(lookup('scripts/foo.test.ts').code, 1);
  assert.equal(lookup('foo.test.ts').code, 1);
  assert.equal(lookup('pytest:backend/tests/ready.test.ts').code, 1, 'suite must match');
  const namespaceCases = [
    ['vitest-backend:scripts/check.mjs', 1],
    ['battery:home.page', 1],
    ['vitest-backend:backend/tests/bare.test.ts', 0],
    ['scripts/check.mjs', 1],
    ['home.page', 1],
    ['backend/tests/bare.test.ts', 0],
    ['check:backend/tests/ready.test.ts', 1],
    ['recipe:scripts/check.mjs', 1],
    ['check:home.page', 1],
  ];
  assert.deepEqual(
    namespaceCases.map(([key]) => [key, lookup(key).code]),
    namespaceCases,
    'test owners accept bare markers while check and recipe owners stay in their namespace',
  );
});

test('--history lists daily red plans in any lane within the window, exit code unchanged (plan 6124)', () => {
  const root = mkdtempSync(join(tmpdir(), 'red-history-'));
  sh(root, ['init', '-q']);
  const KEY = 'vitest-frontend:frontend/src/lib/__tests__/gate.test.ts';
  const own = `<!-- owns-red: ${KEY} -->`;
  const plans = [
    ['archive/5900-Infra-full-suite-red-20261030.md', own], // outside a 14-day window
    ['archive/5990-Infra-full-suite-red-20261111.md', own],
    ['archive/6024-Infra-full-suite-red-20261112.md', own],
    ['archive/6020-SOL-Infra-full-suite-red-20261110.md', own], // Sol-lane basename (review 6ce4dc)
    ['archive/6019-FABLE-Infra-full-suite-red-20261110-run2.md', own], // legacy lane marker (review lzn80y)
    ['archive/6025-Infra-full-suite-red-20261112-run2.md', own], // same day, second run
    ['waiting-blocked/6050-Infra-full-suite-red-20261113.md', own],
    ['ready/6060-Infra-full-suite-red-20261113-run2.md', '<!-- owns-red: pytest:other.py -->'],
    ['archive/6061-Infra-not-a-daily-plan.md', own], // marker, but not a daily slug
    ['archive/6062-Infra-full-suite-red-20261114.md', own], // after "today"
  ];
  for (const [path, body] of plans) {
    mkdirSync(join(root, P, path, '..'), { recursive: true });
    writeFileSync(join(root, P, path), body);
  }
  touch(root, ['frontend/src/lib/__tests__/gate.test.ts', 'other.py']);
  sh(root, ['add', '.']);
  sh(root, ['commit', '-qm', 'plans']);
  const today = new Date('2026-11-13T23:30:00Z');
  const call = (argv, opts = {}) => {
    const lines = [];
    const code = run(['--ref', 'HEAD', '--repo', root, ...argv], {
      out: (l) => lines.push(l),
      err: () => {},
      today,
      ...opts,
    });
    return { code, lines };
  };
  const plain = call([KEY]);
  const hist = call(['--history', '14', KEY]);
  assert.equal(hist.code, plain.code, 'history never changes the exit code');
  assert.equal(plain.code, 1, 'no counting-lane owner');
  assert.deepEqual(hist.lines.slice(0, plain.lines.length), plain.lines);
  assert.deepEqual(hist.lines.slice(plain.lines.length), [
    'history: 6019 2026-11-10',
    'history: 6020 2026-11-10',
    'history: 5990 2026-11-11',
    'history: 6024 2026-11-12',
    'history: 6025 2026-11-12',
    'history: 6050 2026-11-13',
    'history-days: 4 of 14',
  ]);
  // The window is inclusive of today and of today-(days-1); --today overrides the clock.
  assert.deepEqual(call(['--history', '2', '--today', '2026-11-12', KEY]).lines.slice(-4), [
    'history: 5990 2026-11-11',
    'history: 6024 2026-11-12',
    'history: 6025 2026-11-12',
    'history-days: 2 of 2',
  ]);
  assert.deepEqual(call(['--history', '1', KEY]).lines.slice(-2), [
    'history: 6050 2026-11-13',
    'history-days: 1 of 1',
  ]);
  // A key with an in-lane owner keeps exit 0 with history on.
  assert.equal(call(['--history', '14', 'pytest:other.py']).code, 0);
  // Usage errors.
  assert.equal(call(['--history', '0', KEY]).code, 2);
  assert.equal(call(['--history', KEY]).code, 2);
  assert.equal(call(['--history', '14', '--today', '13-11-2026', KEY]).code, 2);
  assert.equal(
    call(['--history', '14', '--today', '2026-02-30', KEY]).code,
    2,
    'not a calendar date (review 2c9b34)',
  );
});

test('an unknown key exits 2 and a read fault exits 3, each with one stderr line (plan 6999)', () => {
  const root = mkdtempSync(join(tmpdir(), 'red-keys-'));
  sh(root, ['init', '-q']);
  mkdirSync(join(root, P, 'ready'), { recursive: true });
  writeFileSync(join(root, P, 'ready/7000-Infra-a.md'), '<!-- owns-red: recipe:home.page -->');
  touch(root, ['scripts/real.test.mjs']);
  sh(root, ['add', '.']);
  sh(root, ['commit', '-qm', 'plans']);
  const call = (argv) => {
    const out = [];
    const err = [];
    const code = run(['--ref', 'HEAD', '--repo', root, ...argv], {
      out: (l) => out.push(l),
      err: (l) => err.push(l),
    });
    return { code, out, err };
  };
  // A short path, a folder and a trailing slash name no file.
  for (const key of ['battery:coord/real.test.mjs', 'scripts', 'battery:scripts/real.test.mjs/']) {
    const r = call(['--history', '14', key]);
    assert.equal(r.code, 2, key);
    assert.deepEqual(r.out, [], `${key}: nothing on stdout`);
    assert.equal(r.err.length, 1, key);
    assert.ok(r.err[0].includes(`unknown key ${key}:`), r.err[0]);
  }
  // One unknown key among good ones refuses the whole call, naming only that key.
  const mixed = call(['--each', 'battery:scripts/real.test.mjs', 'check:nope.mjs']);
  assert.equal(mixed.code, 2);
  assert.deepEqual(mixed.out, []);
  assert.equal(mixed.err.length, 1);
  assert.match(mixed.err[0], /unknown key check:nope\.mjs: no file nope\.mjs at /);
  // A recipe id is not a path, so it is never refused.
  assert.equal(call(['recipe:home.page']).code, 0);
  assert.equal(call(['recipe:no.such.recipe']).code, 1);
  // A read fault is exit 3 with one LOOKUP-FAULT line, never exit 1.
  const fault = call(['--ref', 'no-such-ref', 'battery:scripts/real.test.mjs']);
  assert.equal(fault.code, 3);
  assert.deepEqual(fault.out, []);
  assert.equal(fault.err.length, 1);
  assert.match(fault.err[0], /^LOOKUP-FAULT: /);
});

test('--each: one block per key from one read, red-days, first-seen and REPEAT red done by the tool (plan 6999)', () => {
  const root = mkdtempSync(join(tmpdir(), 'red-each-'));
  sh(root, ['init', '-q']);
  const A = 'vitest-frontend:frontend/src/lib/__tests__/gate.test.ts';
  const B = 'battery:scripts/two.test.mjs';
  const C = 'check:scripts/fresh.mjs';
  const own = (k) => `<!-- owns-red: ${k} -->`;
  const plans = [
    ['archive/6019-FABLE-Infra-full-suite-red-20261110-run2.md', own(A)],
    ['archive/5990-Infra-full-suite-red-20261111.md', own(A)],
    ['archive/6024-Infra-full-suite-red-20261112.md', own(A)],
    ['archive/6025-Infra-full-suite-red-20261112-run2.md', own(A)],
    ['archive/6070-Infra-full-suite-red-20261111.md', own(B)],
    ['archive/6071-Infra-full-suite-red-20261112.md', own(B)],
    ['ready/6080-Infra-fix-b.md', own(B)],
    ['in-progress/6081-Infra-mention-c.md', 'scripts/fresh.mjs'],
  ];
  for (const [path, body] of plans) {
    mkdirSync(join(root, P, path, '..'), { recursive: true });
    writeFileSync(join(root, P, path), body);
  }
  touch(root, [
    'frontend/src/lib/__tests__/gate.test.ts',
    'scripts/two.test.mjs',
    'scripts/fresh.mjs',
  ]);
  sh(root, ['add', '.']);
  sh(root, ['commit', '-qm', 'plans']);
  const call = (argv) => {
    const lines = [];
    const code = run(['--ref', 'HEAD', '--repo', root, '--each', ...argv], {
      out: (l) => lines.push(l),
      err: () => {},
    });
    return { code, lines };
  };
  // Today 2026-11-13: no history line is dated today, so each key gains one red day.
  const r = call(['--history', '14', '--today', '2026-11-13', B, A, C]);
  assert.equal(r.code, 1, 'A and C have no declared owner');
  assert.deepEqual(r.lines, [
    `key: ${B}`,
    'cover: 6080 ready Infra-fix-b',
    'history: 6070 2026-11-11',
    'history: 6071 2026-11-12',
    'history-days: 2 of 14',
    'red-days: 3 of 14',
    'first-seen: 2026-11-11',
    'previous-plans: 6070, 6071',
    `REPEAT red: ${B}, red on 3 of the last 14 days (plans 6070, 6071)`,
    `key: ${A}`,
    'cover: none',
    'history: 6019 2026-11-10',
    'history: 5990 2026-11-11',
    'history: 6024 2026-11-12',
    'history: 6025 2026-11-12',
    'history-days: 3 of 14',
    'red-days: 4 of 14',
    'first-seen: 2026-11-10',
    'previous-plans: 6019, 5990, 6024, 6025',
    `REPEAT red: ${A}, red on 4 of the last 14 days (plans 6019, 5990, 6024, 6025)`,
    `key: ${C}`,
    'cover: none',
    'history-days: 0 of 14',
    'red-days: 1 of 14',
    'first-seen: 2026-11-13',
    'previous-plans: none',
  ]);
  assert.ok(!r.lines.some((l) => l.startsWith('mentions')), '--each prints no mentions');
  // Today 2026-11-12: a history line is dated today, so it is not counted twice; 2 is no repeat.
  const t = call(['--history', '14', '--today', '2026-11-12', B]);
  assert.equal(t.code, 0, 'every key covered');
  assert.deepEqual(t.lines.slice(-4), [
    'history-days: 2 of 14',
    'red-days: 2 of 14',
    'first-seen: 2026-11-11',
    'previous-plans: 6070, 6071',
  ]);
  // Without --history a block is the key and its cover lines only.
  assert.deepEqual(call([B, C]).lines, [
    `key: ${B}`,
    'cover: 6080 ready Infra-fix-b',
    `key: ${C}`,
    'cover: none',
  ]);
});

test('planMarkerValues: only a marker on a line of its own counts, values come back exactly as written (plan 6566)', () => {
  const mark = (name, value) => `<!-- ${name}: ${value} -->`;
  const body = [
    '# A plan',
    mark('owns-walk', 'walk:item-005:no-scroll-jump:Pixel 7 412x732 · after chip Sista vilan'),
    `  ${mark('owns-walk', 'walk:item-006:section-present:desktop 1440x900 · after load')}  `,
    `A sentence with ${mark('owns-walk', 'walk:item-007:x:y')} inside it.`,
    `\`${mark('owns-walk', 'walk:item-008:x:y')}\``,
    mark('owns-red', 'vitest-backend:backend/tests/a.test.ts'),
    mark('owns-walk', 'walk:item-009:edges-aligned:Åre ö  '),
    '',
  ].join('\n');
  assert.deepEqual(planMarkerValues(body, 'owns-walk'), [
    'walk:item-005:no-scroll-jump:Pixel 7 412x732 · after chip Sista vilan',
    'walk:item-006:section-present:desktop 1440x900 · after load',
    'walk:item-009:edges-aligned:Åre ö  ',
  ]);
  assert.deepEqual(planMarkerValues(body, 'owns-red'), ['vitest-backend:backend/tests/a.test.ts']);
  assert.deepEqual(planMarkerValues('', 'owns-walk'), []);
});
