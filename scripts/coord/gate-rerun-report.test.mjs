// New test file: name-pair of the new gate-rerun-report module (plan 4830 G).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();

const script = new URL('./gate-rerun-report.mjs', import.meta.url);
const now = '2026-10-13T12:00:00Z';
function run(t, lines, ...args) {
  const dir = mkdtempSync(join(tmpdir(), 'gate-rerun-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, 'telemetry.log');
  if (lines !== null) writeFileSync(log, lines.join('\n'));
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(script), '--log', log, '--now', now, ...args],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr);
  return { stdout: result.stdout, log };
}
const fixture = [
  '# telemetry header',
  '2026-10-07T12:00:00Z branch=A gate=scripts-battery result=pass dur_s=120 sel=2 sha=abc trigger=session proven=0',
  '2026-10-08T12:00:00Z branch=A gate=scripts-battery result=chunked dur_s=60 sel=2 sha=abc trigger=prep',
  '2026-10-09T12:00:00Z branch=A gate=scripts-battery result=fail dur_s=180 sel=2 sha=def trigger=prep',
  '2026-10-10T12:00:00Z branch=B gate=scripts-battery result=pass dur_s=60 sel=full phase=land workers=2 trigger=cloud',
  '2026-10-11T12:00:00Z branch=A gate=scripts-battery result=cache-hit dur_s=0 sel=2 sha=abc',
  '2026-10-07T12:00:00Z branch=A gate=pytest-backend-scripts result=pass dur_s=60 sel=full phase=land',
  '2026-10-08T12:00:00Z branch=A gate=pytest-backend-scripts result=self-healed dur_s=120 sel=full phase=land',
  '2026-10-09T12:00:00Z gate=pytest-backend-scripts result=pass dur_s=60 sel=full',
  '2026-10-10T12:00:00Z gate=pytest-backend-scripts result=no-verdict dur_s=60 sel=full',
];
test('by-class and by-trigger totals and stricter same-content repeats', (t) => {
  const report = JSON.parse(run(t, fixture, '--json').stdout);
  assert.deepEqual(report.byClass.battery, {
    executedMinutes: 7,
    repeatMinutes: 4,
    repeatSharePct: (4 / 7) * 100,
    rows: 4,
    sameContentRepeatMinutes: 1,
  });
  assert.equal(report.byClass.pytest.executedMinutes, 5);
  assert.equal(report.byClass.pytest.repeatMinutes, 2);
  assert.equal(report.byTrigger.prep.repeatMinutes, 4);
  assert.equal(report.byTrigger['(none)'].executedMinutes, 5);
  assert.equal(report.byTrigger.cloud.repeatMinutes, 0);
  assert.equal(report.unknownBranchRows, 2);
  assert.equal(report.contentKeyRows, 3);
});
test('seven-day window uses chronological earlier passes, excludes old and future rows', (t) => {
  const rows = [
    '2026-10-06T11:59:59Z branch=A gate=tsc-backend result=pass dur_s=60',
    '2026-10-13T12:00:01Z branch=A gate=tsc-backend result=pass dur_s=60',
    '2026-10-07T12:00:00Z branch=A gate=tsc-backend result=fail dur_s=60',
    '2026-10-06T12:00:00Z branch=A gate=tsc-backend result=pass dur_s=60',
  ];
  const report = JSON.parse(run(t, rows, '--days', '7', '--json').stdout);
  assert.equal(report.byClass.typecheck.executedMinutes, 2);
  assert.equal(report.byClass.typecheck.repeatMinutes, 1);
  assert.equal(report.byClass.typecheck.sameContentRepeatMinutes, 0);
  assert.match(run(t, rows).stdout, /No sha=/);
});
test('malformed rows are counted and unknown duration is disclosed', (t) => {
  const report = JSON.parse(
    run(
      t,
      [
        ...fixture,
        'garbage',
        'bad-date gate=build result=pass dur_s=60',
        '2026-10-09T00:00:00Z gate=build result=pass dur_s=-1',
        '2026-10-09T00:00:00Z branch=A gate=build result=pass dur_s=unknown',
      ],
      '--json',
    ).stdout,
  );
  assert.equal(report.malformedLines, 3);
  assert.equal(report.unknownDurationRows, 1);
  assert.equal(report.byClass.build.rows, 1);
});
test('plain output prints both tables and content coverage', (t) => {
  const { stdout } = run(t, fixture, '--days', '7');
  assert.match(stdout, /By gate class/);
  assert.match(stdout, /By trigger/);
  assert.match(stdout, /battery\s+7\.00\s+4\.00\s+57\.14/);
  assert.match(stdout, /sha is a commit proxy/);
});
test('missing log exits successfully with its path', (t) => {
  const { stdout, log } = run(t, null);
  assert.equal(stdout.trim(), `no telemetry log at ${log}`);
});

test('all gate classes, same-second order, skipped passes and arbitrary trigger names', (t) => {
  const rows = [
    '2026-10-09T00:00:00Z branch=A gate=vitest-backend-direct result=pass dur_s=60 sha=abc trigger=__proto__',
    '2026-10-09T00:00:00Z branch=A gate=vitest-backend-direct result=cap-kill dur_s=60 sha=abc trigger=__proto__',
    '2026-10-09T00:00:00Z branch=A gate=build result=skipped dur_s=60',
    '2026-10-10T00:00:00Z branch=A gate=build result=fail dur_s=60',
    '2026-10-10T00:00:00Z ref=refs/heads/A gate=mobile-gate result=pass dur_s=60 sha=mobile',
    '2026-10-11T00:00:00Z ref=refs/heads/A gate=mobile-gate result=no-verdict dur_s=60 sha=mobile',
    '2026-10-11T00:00:00Z branch=A gate=market-copy result=fail dur_s=60',
  ];
  const report = JSON.parse(run(t, rows, '--json').stdout);
  assert.equal(report.byClass.vitest.sameContentRepeatMinutes, 1);
  assert.equal(report.byTrigger.__proto__.rows, 2);
  assert.equal(report.byClass.build.repeatMinutes, 0);
  assert.equal(report.byClass.mobile.repeatMinutes, 1);
  assert.equal(report.byClass.other.executedMinutes, 1);
});

test('land build and mobile names map to their classes without same-content evidence', (t) => {
  const rows = ['next-build', 'mobile-gate'].flatMap((gate) => [
    `2026-10-09T00:00:00Z branch=A gate=${gate} result=pass dur_s=60 phase=land content_key=ignored key=ignored`,
    `2026-10-10T00:00:00Z branch=A gate=${gate} result=pass dur_s=60 phase=land content_key=ignored key=ignored`,
  ]);
  const report = JSON.parse(run(t, rows, '--json').stdout);
  for (const name of ['build', 'mobile']) {
    assert.equal(report.byClass[name].repeatMinutes, 1);
    assert.equal(report.byClass[name].sameContentRepeatMinutes, 0);
  }
  assert.equal(report.contentKeyRows, 0);
  assert.match(run(t, rows).stdout, /land rows carry no sha=/);
});
