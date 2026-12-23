// scripts/stamp-cloud-exec.test.mjs — modeled on stamp-exec-model.test.mjs: unit
// tests for the pure helpers (setFrontmatterKey, upsertCloudExecReason,
// stripCloudExecReason) PLUS end-to-end subprocess tests against a throwaway
// isolated git repo (the shared test-helpers/isolated-plan-repo.mjs scaffold —
// plan 1797; it also clears the inherited git env vars at import, plan 338).
// The .claude/ and .husky/ gate tests live in stamp-cloud-exec.gates.test.mjs;
// the shared fixture lives in test-helpers/stamp-cloud-exec-test-helpers.mjs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTool as runStamp } from '../test-helpers/isolated-plan-repo.mjs';
import {
  setFrontmatterKey,
  upsertCloudExecReason,
  stripCloudExecReason,
  findClaudeDirReference,
  assertNoBrowserDowngrade,
  assertBrowserEnvForLiveCheck,
  buildCloudExecAxis,
  VALID_CLOUD_ENV,
  upsertCloudReposBanner,
} from './stamp-cloud-exec.mjs';
import { registerLiveCheckPaths } from './reviewable-paths.mjs';
import { parseCloudRepos, VALID_CLOUD_REPOS, CLOUD_REPOS } from './cloud-repos-lib.mjs';
import { parseDrainMeta } from './queue-drain.mjs';
import { DEFAULT_BODY, makeIsolatedRepo } from '../test-helpers/stamp-cloud-exec-test-helpers.mjs';

// ─────────────────────────── pure-function tests ───────────────────────────

test('setFrontmatterKey: inserts cloudExec into an existing block, preserving siblings', () => {
  const out = setFrontmatterKey('---\nsummary: x\n---\n\n# T\n', 'cloudExec', 'true');
  assert.match(out, /^summary: x$/m);
  assert.match(out, /^cloudExec: true$/m);
  assert.equal((out.match(/^---$/gm) || []).length, 2);
});

test('setFrontmatterKey: replaces an existing cloudExec value in place', () => {
  const out = setFrontmatterKey(
    '---\nsummary: x\ncloudExec: false\n---\n\n# T\n',
    'cloudExec',
    'true',
  );
  assert.equal((out.match(/^cloudExec:/gm) || []).length, 1);
  assert.match(out, /^cloudExec: true$/m);
});

test('upsertCloudExecReason: inserts a new banner right after the last SEED-WRITE/Cost banner', () => {
  const body = [
    '---',
    'summary: x',
    '---',
    '',
    '> 🟩 **SEED-WRITE: no**',
    '> 💰 **Cost forecast:** $0',
    '',
    '# T',
    '',
  ].join('\n');
  const out = upsertCloudExecReason(body, 'needs Playwright/Chrome the sandbox lacks');
  assert.match(
    out,
    /^> ☁️ \*\*cloudExec: false\*\* — needs Playwright\/Chrome the sandbox lacks$/m,
  );
  // it sits directly below the Cost-forecast banner (the last banner line)
  const lines = out.split('\n');
  const costIdx = lines.findIndex((l) => /Cost forecast/.test(l));
  assert.match(lines[costIdx + 1], /cloudExec: false/);
});

test('upsertCloudExecReason: replaces an existing cloudExec banner in place (idempotent, no dup)', () => {
  const body = [
    '---',
    'summary: x',
    '---',
    '',
    '> 🟩 **SEED-WRITE: no**',
    '> ☁️ **cloudExec: false** — old reason',
    '',
    '# T',
    '',
  ].join('\n');
  const out = upsertCloudExecReason(body, 'new reason');
  assert.equal((out.match(/cloudExec: false/g) || []).length, 1);
  assert.match(out, /cloudExec: false\*\* — new reason/);
  assert.doesNotMatch(out, /old reason/);
});

test('upsertCloudExecReason: no banners present ⇒ inserts right after the frontmatter block', () => {
  const out = upsertCloudExecReason('---\nsummary: x\n---\n\n# T\n', 'no local keys');
  const lines = out.split('\n');
  // frontmatter closes at the second '---'; the banner follows it
  const fenceIdxs = lines.reduce((a, l, i) => (l === '---' ? [...a, i] : a), []);
  assert.match(lines[fenceIdxs[1] + 1], /cloudExec: false/);
});

test('stripCloudExecReason: removes a cloudExec banner and collapses the doubled blank', () => {
  const body = [
    '---',
    'summary: x',
    '---',
    '',
    '> 🟩 **SEED-WRITE: no**',
    '> ☁️ **cloudExec: false** — some reason',
    '',
    '# T',
    '',
  ].join('\n');
  const out = stripCloudExecReason(body);
  assert.doesNotMatch(out, /cloudExec/);
  assert.doesNotMatch(out, /\n\n\n/); // no triple-newline left behind
  assert.match(out, /SEED-WRITE: no/);
});

test('stripCloudExecReason: no-op when there is no banner', () => {
  const body = '---\nsummary: x\n---\n\n# T\n';
  assert.equal(stripCloudExecReason(body), body);
});

// plan 1781 review [1]: a CRLF body must collapse the doubled blank too — a bare
// `/\n{3,}/` no-ops on CRLF (the interleaved `\r` breaks the run of `\n`s). The
// banner sits BETWEEN two blank lines, so removing it leaves them adjacent.
test('stripCloudExecReason: collapses the doubled blank on a CRLF body (EOL-agnostic)', () => {
  const body = [
    '---',
    'summary: x',
    '---',
    '',
    '> ☁️ **cloudExec: false** — r',
    '',
    '# T',
    '',
  ].join('\r\n');
  const out = stripCloudExecReason(body);
  assert.doesNotMatch(out, /cloudExec/);
  assert.doesNotMatch(out, /\r\n\r\n\r\n/); // the removal's doubled blank was collapsed
  assert.match(out, /---\r\n\r\n# T/); // exactly one blank between frontmatter and heading
});

// ─────────────────────────── subprocess / repo tests ───────────────────────────

test('5250 S6: the #6 hint is advisory for the parsed approvalGates frontmatter stamp', (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  for (const body of [
    DEFAULT_BODY.replace('seedWrite: false', 'seedWrite: false\napprovalGates: [cards]'),
    DEFAULT_BODY.replace(
      'seedWrite: false',
      'seedWrite: false\napprovalGates: [holdout, apply] # gates',
    ),
  ]) {
    const { axis } = buildCloudExecAxis('false', {
      reason: '#6: a live exchange is needed',
      rubric: '6-account',
    });
    assert.doesNotThrow(() => axis.preflight(body));
    const stamped = axis.mutateBody(body);
    assert.match(stamped, /^cloudExec: false$/m);
    assert.match(stamped, /cloudExec: false\*\* — #6: a live exchange is needed/);
    assert.match(stamped, /approvalGates:/);
  }
  assert.equal(warn.mock.callCount(), 2);
  assert.match(
    warn.mock.calls[0].arguments[0],
    /ADVISORY.*declares approval gates.*rubric #6 may not apply.*docs\/coord\/cloud-drains\.md #6/,
  );
});

test('5250 S6: no hint for prose-only approvalGates, other reasons, absent stamps, or true stamps', (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  for (const [target, reason, body] of [
    ['false', '#6: needs a live exchange', DEFAULT_BODY],
    [
      'false',
      '#6: needs a live exchange',
      `${DEFAULT_BODY}\nThis mentions approvalGates in prose only.`,
    ],
    ['false', '#6: needs a live exchange', `${DEFAULT_BODY}\napprovalGates: [cards]\n`],
    [
      'false',
      '#8: shared resource',
      DEFAULT_BODY.replace('seedWrite: false', 'seedWrite: false\napprovalGates: [cards]'),
    ],
    [
      'false',
      '#60: unrelated reason',
      DEFAULT_BODY.replace('seedWrite: false', 'seedWrite: false\napprovalGates: [cards]'),
    ],
    [
      'true',
      '#6: old reason',
      DEFAULT_BODY.replace('seedWrite: false', 'seedWrite: false\napprovalGates: [cards]'),
    ],
  ]) {
    const rubric = target === 'false' ? '8' : undefined; // plan 8457 D8
    const { axis } = buildCloudExecAxis(target, { reason, rubric });
    assert.doesNotThrow(() => axis.preflight?.(body));
  }
  assert.equal(warn.mock.callCount(), 0);
});

test('5250 S6: --dry false with #6 and approvalGates exits zero with an advisory', () => {
  const body = DEFAULT_BODY.replace('seedWrite: false', 'seedWrite: false\napprovalGates: [cards]');
  const repo = makeIsolatedRepo({ body });
  try {
    const res = runStamp(
      repo.dir,
      [
        '1000',
        'false',
        '--reason',
        '#6: operator approves the cards',
        '--rubric',
        '6-yes',
        '--dry',
      ],
      repo.stampCloudExec,
    );
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(`${res.stdout}${res.stderr}`, /ADVISORY.*rubric #6 may not apply/);
    assert.match(res.stdout, /\[dry\] set cloudExec: false/);
    assert.equal(repo.g('show', 'HEAD:docs/superpowers/plans/ready/1000-Other-foo.md'), body);
  } finally {
    repo.cleanup();
  }
});

test('stamp-cloud-exec: stamping true sets cloudExec: true (no body banner)', () => {
  const repo = makeIsolatedRepo();
  try {
    const res = runStamp(repo.dir, ['1000', 'true'], repo.stampCloudExec);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    const body = repo.g('show', 'origin/master:docs/superpowers/plans/ready/1000-Other-foo.md');
    assert.match(body, /^cloudExec: true$/m);
    assert.doesNotMatch(body, /☁️/);
    assert.match(body, /^summary: Test plan for stamp-cloud-exec$/m); // siblings preserved
  } finally {
    repo.cleanup();
  }
});

test('stamp-cloud-exec: stamping false sets cloudExec: false AND records the reason banner', () => {
  const repo = makeIsolatedRepo();
  try {
    const res = runStamp(
      repo.dir,
      ['1000', 'false', '--reason', 'needs Playwright/Chrome the sandbox lacks', '--rubric', '1'],
      repo.stampCloudExec,
    );
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    const body = repo.g('show', 'origin/master:docs/superpowers/plans/ready/1000-Other-foo.md');
    assert.match(body, /^cloudExec: false$/m);
    assert.match(
      body,
      /^> ☁️ \*\*cloudExec: false\*\* — needs Playwright\/Chrome the sandbox lacks$/m,
    );
  } finally {
    repo.cleanup();
  }
});

test('stamp-cloud-exec: a false stamp with NO --reason fails (exit 2) and mutates nothing', () => {
  const repo = makeIsolatedRepo();
  try {
    const res = runStamp(repo.dir, ['1000', 'false'], repo.stampCloudExec);
    assert.equal(res.code, 2, `expected exit 2\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(`${res.stderr}${res.stdout}`, /REQUIRES --reason/);
    repo.g('fetch', '-q', 'origin', 'master');
    const body = repo.g('show', 'origin/master:docs/superpowers/plans/ready/1000-Other-foo.md');
    assert.doesNotMatch(body, /cloudExec/);
  } finally {
    repo.cleanup();
  }
});

test('stamp-cloud-exec: re-stamping true STRIPS a prior false reason banner', () => {
  const repo = makeIsolatedRepo();
  try {
    let res = runStamp(
      repo.dir,
      ['1000', 'false', '--reason', 'no local keys', '--rubric', '3'],
      repo.stampCloudExec,
    );
    assert.equal(res.code, 0, `false stamp failed\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    res = runStamp(repo.dir, ['1000', 'true'], repo.stampCloudExec);
    assert.equal(res.code, 0, `true stamp failed\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    const body = repo.g('show', 'origin/master:docs/superpowers/plans/ready/1000-Other-foo.md');
    assert.match(body, /^cloudExec: true$/m);
    assert.doesNotMatch(body, /☁️/);
    assert.doesNotMatch(body, /no local keys/);
  } finally {
    repo.cleanup();
  }
});

test('stamp-cloud-exec: refuses in-progress/ and leaves a clean, unstamped tree', () => {
  const repo = makeIsolatedRepo({ startFolder: 'in-progress' });
  try {
    const res = runStamp(repo.dir, ['1000', 'true'], repo.stampCloudExec);
    assert.notEqual(res.code, 0, `expected non-zero\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(`${res.stderr}${res.stdout}`, /refusing to stamp .* in-progress\//);
    assert.equal(
      repo.g('status', '--porcelain', '--untracked-files=no').trim(),
      '',
      'MAIN tracked tree should be untouched',
    );
  } finally {
    repo.cleanup();
  }
});

test('stamp-cloud-exec: --dry previews without mutating anything', () => {
  const repo = makeIsolatedRepo();
  try {
    const res = runStamp(repo.dir, ['1000', 'true', '--dry'], repo.stampCloudExec);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(res.stdout, /\[dry\] set cloudExec: true/);
    repo.g('fetch', '-q', 'origin', 'master');
    const body = repo.g('show', 'origin/master:docs/superpowers/plans/ready/1000-Other-foo.md');
    assert.doesNotMatch(body, /cloudExec/);
  } finally {
    repo.cleanup();
  }
});

test('stamp-cloud-exec: invalid cloudExec value is rejected (exit 2)', () => {
  const repo = makeIsolatedRepo();
  try {
    const res = runStamp(repo.dir, ['1000', 'maybe'], repo.stampCloudExec);
    assert.equal(res.code, 2, `expected exit 2\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(`${res.stderr}${res.stdout}`, /invalid cloudExec value/);
  } finally {
    repo.cleanup();
  }
});

// ─────────────────────────── plan 1925: the --env (cloudEnv) axis ───────────────────────────

test('stamp-cloud-exec: true --env full writes BOTH frontmatter keys in one atomic stamp', () => {
  const repo = makeIsolatedRepo();
  try {
    const res = runStamp(repo.dir, ['1000', 'true', '--env', 'full'], repo.stampCloudExec);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    const body = repo.g('show', 'origin/master:docs/superpowers/plans/ready/1000-Other-foo.md');
    assert.match(body, /^cloudExec: true$/m);
    assert.match(body, /^cloudEnv: full$/m);
    assert.match(body, /^summary: Test plan for stamp-cloud-exec$/m); // siblings preserved
    // one commit carries both keys — the axes can never be half-stamped
    const subject = repo.g('log', '-1', '--format=%s', 'origin/master');
    assert.match(subject, /cloudExec: true cloudEnv: full/);
  } finally {
    repo.cleanup();
  }
});

test('stamp-cloud-exec: true --env trusted writes an explicit cloudEnv: trusted', () => {
  const repo = makeIsolatedRepo();
  try {
    const res = runStamp(repo.dir, ['1000', 'true', '--env', 'trusted'], repo.stampCloudExec);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    const body = repo.g('show', 'origin/master:docs/superpowers/plans/ready/1000-Other-foo.md');
    assert.match(body, /^cloudEnv: trusted$/m);
  } finally {
    repo.cleanup();
  }
});

test('stamp-cloud-exec: --env alongside a false stamp REFUSES (exit 2) and mutates nothing', () => {
  const repo = makeIsolatedRepo();
  try {
    const res = runStamp(
      repo.dir,
      ['1000', 'false', '--env', 'full', '--reason', 'x'],
      repo.stampCloudExec,
    );
    assert.equal(res.code, 2, `expected exit 2\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(`${res.stderr}${res.stdout}`, /--env is only legal alongside a `true` stamp/);
    repo.g('fetch', '-q', 'origin', 'master');
    const body = repo.g('show', 'origin/master:docs/superpowers/plans/ready/1000-Other-foo.md');
    assert.doesNotMatch(body, /cloudExec|cloudEnv/);
  } finally {
    repo.cleanup();
  }
});

test('stamp-cloud-exec: invalid --env value is rejected (exit 2)', () => {
  const repo = makeIsolatedRepo();
  try {
    const res = runStamp(repo.dir, ['1000', 'true', '--env', 'open'], repo.stampCloudExec);
    assert.equal(res.code, 2, `expected exit 2\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(`${res.stderr}${res.stdout}`, /invalid --env value/);
  } finally {
    repo.cleanup();
  }
});

test('stamp-cloud-exec: bare stamps leave an existing cloudEnv key untouched (independent axes)', () => {
  // Chain: true --env full → false --reason (bare) → true (bare). The cloudEnv
  // key written by the first stamp must survive both bare restamps — a cloudExec
  // flip must never silently clear a plan's env routing. (Each step changes
  // content; an idempotent same-value restamp has nothing to commit and errors,
  // which is pre-existing stamp-lib behavior, deliberately not exercised here.)
  const repo = makeIsolatedRepo();
  try {
    let res = runStamp(repo.dir, ['1000', 'true', '--env', 'full'], repo.stampCloudExec);
    assert.equal(res.code, 0, `env stamp failed\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    res = runStamp(
      repo.dir,
      ['1000', 'false', '--reason', 'blocker appeared', '--rubric', '5'],
      repo.stampCloudExec,
    );
    assert.equal(res.code, 0, `false stamp failed\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    let body = repo.g('show', 'origin/master:docs/superpowers/plans/ready/1000-Other-foo.md');
    assert.match(body, /^cloudExec: false$/m);
    assert.match(body, /^cloudEnv: full$/m); // routing survived the false stamp
    res = runStamp(repo.dir, ['1000', 'true'], repo.stampCloudExec);
    assert.equal(res.code, 0, `bare restamp failed\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    body = repo.g('show', 'origin/master:docs/superpowers/plans/ready/1000-Other-foo.md');
    assert.match(body, /^cloudExec: true$/m);
    assert.match(body, /^cloudEnv: full$/m); // …and the bare true restamp
    assert.doesNotMatch(body, /☁️/); // the false banner was stripped as usual
  } finally {
    repo.cleanup();
  }
});

test('stamp-cloud-exec: --dry with --env previews both keys and mutates nothing', () => {
  const repo = makeIsolatedRepo();
  try {
    const res = runStamp(repo.dir, ['1000', 'true', '--env', 'full', '--dry'], repo.stampCloudExec);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(res.stdout, /\[dry\] set cloudExec: true/);
    assert.match(res.stdout, /\[dry\] set cloudEnv: full/);
    repo.g('fetch', '-q', 'origin', 'master');
    const body = repo.g('show', 'origin/master:docs/superpowers/plans/ready/1000-Other-foo.md');
    assert.doesNotMatch(body, /cloudExec|cloudEnv/);
  } finally {
    repo.cleanup();
  }
});

// ─────────────────────────── plan 2250: --env browser + the anti-downgrade guard ───────────────────────────

test('assertNoBrowserDowngrade: throws (fatal) when the body already has cloudEnv: browser and newEnv is full', () => {
  const body = '---\nsummary: x\ncloudEnv: browser\n---\n\n# T\n';
  assert.throws(
    () => assertNoBrowserDowngrade(body, 'full'),
    (e) => e.fatal === true && /refusing to restamp cloudEnv: browser → full/.test(e.message),
  );
});

test('assertNoBrowserDowngrade: throws (fatal) when the body already has cloudEnv: browser and newEnv is trusted — the SAME lesson, the other rung down', () => {
  const body = '---\nsummary: x\ncloudEnv: browser\n---\n\n# T\n';
  assert.throws(
    () => assertNoBrowserDowngrade(body, 'trusted'),
    (e) => e.fatal === true && /refusing to restamp cloudEnv: browser → trusted/.test(e.message),
  );
});

test('assertNoBrowserDowngrade: no-op when newEnv is not full/trusted (e.g. browser→browser, or unset)', () => {
  const body = '---\nsummary: x\ncloudEnv: browser\n---\n\n# T\n';
  assert.doesNotThrow(() => assertNoBrowserDowngrade(body, 'browser'));
  assert.doesNotThrow(() => assertNoBrowserDowngrade(body, undefined));
});

test('assertNoBrowserDowngrade: no-op when the body has no existing cloudEnv (first stamp)', () => {
  assert.doesNotThrow(() => assertNoBrowserDowngrade('---\nsummary: x\n---\n\n# T\n', 'full'));
  assert.doesNotThrow(() => assertNoBrowserDowngrade('---\nsummary: x\n---\n\n# T\n', 'trusted'));
});

test('assertNoBrowserDowngrade: no-op when the body already has cloudEnv: full or trusted', () => {
  assert.doesNotThrow(() =>
    assertNoBrowserDowngrade('---\nsummary: x\ncloudEnv: full\n---\n\n# T\n', 'full'),
  );
  assert.doesNotThrow(() =>
    assertNoBrowserDowngrade('---\nsummary: x\ncloudEnv: trusted\n---\n\n# T\n', 'full'),
  );
  assert.doesNotThrow(() =>
    assertNoBrowserDowngrade('---\nsummary: x\ncloudEnv: full\n---\n\n# T\n', 'trusted'),
  );
  assert.doesNotThrow(() =>
    assertNoBrowserDowngrade('---\nsummary: x\ncloudEnv: trusted\n---\n\n# T\n', 'trusted'),
  );
});

test('stamp-cloud-exec: true --env browser writes cloudEnv: browser', () => {
  const repo = makeIsolatedRepo();
  try {
    const res = runStamp(repo.dir, ['1000', 'true', '--env', 'browser'], repo.stampCloudExec);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    const body = repo.g('show', 'origin/master:docs/superpowers/plans/ready/1000-Other-foo.md');
    assert.match(body, /^cloudExec: true$/m);
    assert.match(body, /^cloudEnv: browser$/m);
  } finally {
    repo.cleanup();
  }
});

test('stamp-cloud-exec: restamping cloudEnv: browser → --env full REFUSES (exit 2, fatal) and mutates nothing (the 2241 lesson as a check)', () => {
  const repo = makeIsolatedRepo();
  try {
    let res = runStamp(repo.dir, ['1000', 'true', '--env', 'browser'], repo.stampCloudExec);
    assert.equal(res.code, 0, `browser stamp failed\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    res = runStamp(repo.dir, ['1000', 'true', '--env', 'full'], repo.stampCloudExec);
    assert.equal(res.code, 2, `expected exit 2\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(`${res.stderr}${res.stdout}`, /refusing to restamp cloudEnv: browser → full/);
    repo.g('fetch', '-q', 'origin', 'master');
    const body = repo.g('show', 'origin/master:docs/superpowers/plans/ready/1000-Other-foo.md');
    assert.match(body, /^cloudEnv: browser$/m); // unchanged — the refusal must not partially land
  } finally {
    repo.cleanup();
  }
});

test('stamp-cloud-exec: restamping cloudEnv: browser → --env trusted REFUSES too (exit 2, fatal) and mutates nothing', () => {
  const repo = makeIsolatedRepo();
  try {
    let res = runStamp(repo.dir, ['1000', 'true', '--env', 'browser'], repo.stampCloudExec);
    assert.equal(res.code, 0, `browser stamp failed\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    res = runStamp(repo.dir, ['1000', 'true', '--env', 'trusted'], repo.stampCloudExec);
    assert.equal(res.code, 2, `expected exit 2\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(`${res.stderr}${res.stdout}`, /refusing to restamp cloudEnv: browser → trusted/);
    repo.g('fetch', '-q', 'origin', 'master');
    const body = repo.g('show', 'origin/master:docs/superpowers/plans/ready/1000-Other-foo.md');
    assert.match(body, /^cloudEnv: browser$/m); // unchanged — the refusal must not partially land
  } finally {
    repo.cleanup();
  }
});

test('stamp-cloud-exec: restamping cloudEnv: browser → --env browser (idempotent direction) is fine', () => {
  const repo = makeIsolatedRepo();
  try {
    let res = runStamp(repo.dir, ['1000', 'true', '--env', 'browser'], repo.stampCloudExec);
    assert.equal(res.code, 0);
    // a bare true restamp (no --env) leaves cloudEnv: browser untouched — independent axes
    res = runStamp(
      repo.dir,
      ['1000', 'false', '--reason', 'temp', '--rubric', '5'],
      repo.stampCloudExec,
    );
    assert.equal(res.code, 0, `false stamp failed\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    res = runStamp(repo.dir, ['1000', 'true'], repo.stampCloudExec);
    assert.equal(res.code, 0, `bare restamp failed\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    const body = repo.g('show', 'origin/master:docs/superpowers/plans/ready/1000-Other-foo.md');
    assert.match(body, /^cloudEnv: browser$/m);
  } finally {
    repo.cleanup();
  }
});

// ─────────────────────────── plan 2313: --env webkit + the extended anti-downgrade guard ───────────────────────────

test('VALID_CLOUD_ENV: webkit is a legal value, slotted between full and browser on the ladder', () => {
  assert.deepEqual(VALID_CLOUD_ENV, ['trusted', 'full', 'webkit', 'browser']);
});

// ─────────────────────────── plan 2323: the CLOUD_ENV_RUNGS ladder table ───────────────────────────

test('cloud environment consumers: admission and pinned downgrade behavior for every rung', () => {
  for (const env of [...VALID_CLOUD_ENV, 'unknown']) {
    const body = `---\nsummary: x\nstage: specced\ncloudExec: true\ncloudEnv: ${env}\n---\n\n# T\n`;
    const expected = {
      trusted: [null, null, null],
      full: ['full-env', null, null],
      webkit: ['webkit-env', null, null],
      browser: ['browser-env', 'browser-env', null],
      unknown: [null, null, null],
    }[env];
    for (const [index, lane] of ['trusted', 'full', 'browser'].entries()) {
      assert.equal(
        parseDrainMeta('4521-Coord-test.md', body, { cloudOnly: true, lane }).exclude,
        expected[index],
      );
    }
    const pinned = '---\ncloudEnv: browser\n---\n';
    if (['trusted', 'full', 'webkit'].includes(env))
      assert.throws(() => assertNoBrowserDowngrade(pinned, env), /refusing/);
    else assert.doesNotThrow(() => assertNoBrowserDowngrade(pinned, env));
  }
});

test('assertNoBrowserDowngrade: throws (fatal) when the body already has cloudEnv: browser and newEnv is webkit — a WebKit lane cannot run a pixel-acceptance plan', () => {
  const body = '---\nsummary: x\ncloudEnv: browser\n---\n\n# T\n';
  assert.throws(
    () => assertNoBrowserDowngrade(body, 'webkit'),
    (e) => e.fatal === true && /refusing to restamp cloudEnv: browser → webkit/.test(e.message),
  );
});

test('assertNoBrowserDowngrade: no-op when the body already has cloudEnv: webkit — webkit→full/trusted is deliberately NOT guarded (full lane admits every non-browser rung)', () => {
  assert.doesNotThrow(() =>
    assertNoBrowserDowngrade('---\nsummary: x\ncloudEnv: webkit\n---\n\n# T\n', 'full'),
  );
  assert.doesNotThrow(() =>
    assertNoBrowserDowngrade('---\nsummary: x\ncloudEnv: webkit\n---\n\n# T\n', 'trusted'),
  );
  assert.doesNotThrow(() =>
    assertNoBrowserDowngrade('---\nsummary: x\ncloudEnv: webkit\n---\n\n# T\n', 'webkit'),
  );
});

test('stamp-cloud-exec: true --env webkit writes cloudEnv: webkit', () => {
  const repo = makeIsolatedRepo();
  try {
    const res = runStamp(repo.dir, ['1000', 'true', '--env', 'webkit'], repo.stampCloudExec);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    const body = repo.g('show', 'origin/master:docs/superpowers/plans/ready/1000-Other-foo.md');
    assert.match(body, /^cloudExec: true$/m);
    assert.match(body, /^cloudEnv: webkit$/m);
  } finally {
    repo.cleanup();
  }
});

test('stamp-cloud-exec: restamping cloudEnv: browser → --env webkit REFUSES (exit 2, fatal) and mutates nothing', () => {
  const repo = makeIsolatedRepo();
  try {
    let res = runStamp(repo.dir, ['1000', 'true', '--env', 'browser'], repo.stampCloudExec);
    assert.equal(res.code, 0, `browser stamp failed\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    res = runStamp(repo.dir, ['1000', 'true', '--env', 'webkit'], repo.stampCloudExec);
    assert.equal(res.code, 2, `expected exit 2\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(`${res.stderr}${res.stdout}`, /refusing to restamp cloudEnv: browser → webkit/);
    repo.g('fetch', '-q', 'origin', 'master');
    const body = repo.g('show', 'origin/master:docs/superpowers/plans/ready/1000-Other-foo.md');
    assert.match(body, /^cloudEnv: browser$/m); // unchanged
  } finally {
    repo.cleanup();
  }
});

test('stamp-cloud-exec: restamping cloudEnv: webkit → --env full succeeds — the deliberate non-guard direction', () => {
  const repo = makeIsolatedRepo();
  try {
    let res = runStamp(repo.dir, ['1000', 'true', '--env', 'webkit'], repo.stampCloudExec);
    assert.equal(res.code, 0, `webkit stamp failed\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    res = runStamp(repo.dir, ['1000', 'true', '--env', 'full'], repo.stampCloudExec);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    const body = repo.g('show', 'origin/master:docs/superpowers/plans/ready/1000-Other-foo.md');
    assert.match(body, /^cloudEnv: full$/m);
  } finally {
    repo.cleanup();
  }
});

// ───────────────── the cloudRepos axis (plan 2577) ─────────────────
// The extra-repo axis: which repos beyond vetapp a drain must clone. Orthogonal to
// cloudEnv (a hobby-main plan is Trusted-env runnable), hence its own key, its own
// TRUE-only guard, and its own banner slot.

// plan 3958: CLOUD_REPOS is read from THIS checkout's own coord.config.json — cloud-repos-lib.mjs's
// own header comment names the shape the public coord-kit ships: "a config-less repo therefore
// ships with no extra-repo registry at all... parseCloudRepos simply has nothing to validate
// against". The four tests below exercise real, checkout-specific registry data (vetapp's real
// key is 'hobby-main'), so an empty registry has nothing to validate or parse against — skip
// rather than fail, the same posture the module documents for itself.
const [FIRST_VALID_CLOUD_REPO_KEY] = VALID_CLOUD_REPOS;

test('CLOUD_REPOS: every registry row carries the fields all three consumers read', (t) => {
  if (CLOUD_REPOS.length === 0) {
    t.skip('this checkout configures no coord.config.json cloudRepos rows');
    return;
  }
  for (const r of CLOUD_REPOS) {
    for (const f of ['key', 'url', 'dir', 'tokenEnv', 'note']) {
      assert.ok(r[f], `registry row ${r.key} is missing \`${f}\``);
    }
    assert.match(r.key, /^[a-z0-9-]+$/, 'keys are kebab-case frontmatter tokens');
    assert.match(r.url, /^https:\/\//, 'clone URL is HTTPS');
    assert.doesNotMatch(r.url, /@/, 'no credential may ever be embedded in the clone URL');
  }
  assert.equal(
    new Set(VALID_CLOUD_REPOS).size,
    VALID_CLOUD_REPOS.length,
    'registry keys must be unique',
  );
});

test('parseCloudRepos: splits on commas and/or whitespace, lower-cases, dedupes, preserves order', (t) => {
  if (!FIRST_VALID_CLOUD_REPO_KEY) {
    t.skip('this checkout configures no coord.config.json cloudRepos rows');
    return;
  }
  const key = FIRST_VALID_CLOUD_REPO_KEY;
  assert.deepEqual(parseCloudRepos(key), [key]);
  assert.deepEqual(parseCloudRepos(key.toUpperCase()), [key]);
  assert.deepEqual(parseCloudRepos(`${key}, ${key}`), [key]);
  assert.deepEqual(parseCloudRepos(`  ${key}  `), [key]);
});

test('parseCloudRepos: absent/blank ⇒ empty list (the overwhelmingly common case)', () => {
  assert.deepEqual(parseCloudRepos(undefined), []);
  assert.deepEqual(parseCloudRepos(null), []);
  assert.deepEqual(parseCloudRepos(''), []);
  assert.deepEqual(parseCloudRepos('   '), []);
});

test('parseCloudRepos: strict THROWS on an unknown key, non-strict DROPS it', (t) => {
  // The asymmetry is deliberate: a typo at STAMP time must refuse loudly (the plan would
  // otherwise sit stamped-but-unclonable and the drain would skip it forever in silence),
  // while the ORACLE must never let one bad token in one plan body take selection down. Both
  // lines below are portable — 'nope' is unknown in any registry, empty or not.
  assert.throws(() => parseCloudRepos('nope', { strict: true }), /unknown cloudRepos key/);
  assert.deepEqual(parseCloudRepos('nope'), []);
  if (!FIRST_VALID_CLOUD_REPO_KEY) {
    t.skip(
      'this checkout configures no coord.config.json cloudRepos rows — cannot exercise the mixed known+unknown case',
    );
    return;
  }
  assert.deepEqual(parseCloudRepos(`nope, ${FIRST_VALID_CLOUD_REPO_KEY}`), [
    FIRST_VALID_CLOUD_REPO_KEY,
  ]);
});

test('upsertCloudReposBanner: idempotent, and does NOT collide with the cloudExec banner slot', () => {
  const body = [
    '---',
    'stage: specced',
    '---',
    '',
    '> 🟩 **SEED-WRITE: NO**',
    '',
    '> ☁️ **cloudExec: false** — old reason',
    '',
    '## Problem',
  ].join('\n');
  const once = upsertCloudReposBanner(body, ['hobby-main']);
  assert.match(once, /^> 📦 \*\*cloudRepos: hobby-main\*\* —/m);
  // The two slots are independent — an extra-repo plan can also carry a gate-override banner.
  assert.match(once, /^> ☁️ \*\*cloudExec: false\*\* — old reason$/m);
  assert.equal(upsertCloudReposBanner(once, ['hobby-main']), once, 'second upsert must no-op');
  assert.equal(once.match(/cloudRepos:/g).length, 1, 'never duplicated');
});

test('stamp-cloud-exec: true --repos writes the cloudRepos key AND its banner', () => {
  const repo = makeIsolatedRepo();
  try {
    const res = runStamp(repo.dir, ['1000', 'true', '--repos', 'hobby-main'], repo.stampCloudExec);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    const body = repo.g('show', 'origin/master:docs/superpowers/plans/ready/1000-Other-foo.md');
    assert.match(body, /^cloudExec: true$/m);
    assert.match(body, /^cloudRepos: hobby-main$/m);
    assert.match(body, /^> 📦 \*\*cloudRepos: hobby-main\*\* —/m);
  } finally {
    repo.cleanup();
  }
});

test('stamp-cloud-exec: --repos alongside a false stamp REFUSES (exit 2), mutates nothing', () => {
  const repo = makeIsolatedRepo();
  try {
    const res = runStamp(
      repo.dir,
      ['1000', 'false', '--reason', 'x', '--repos', 'hobby-main'],
      repo.stampCloudExec,
    );
    assert.equal(res.code, 2, `expected exit 2\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(res.stderr, /--repos is only legal alongside a `true` stamp/);
    repo.g('fetch', '-q', 'origin', 'master');
    const body = repo.g('show', 'origin/master:docs/superpowers/plans/ready/1000-Other-foo.md');
    assert.doesNotMatch(body, /cloudRepos/);
    assert.doesNotMatch(body, /^cloudExec:/m);
  } finally {
    repo.cleanup();
  }
});

test('stamp-cloud-exec: an unknown --repos key REFUSES (exit 2), mutates nothing', () => {
  const repo = makeIsolatedRepo();
  try {
    const res = runStamp(repo.dir, ['1000', 'true', '--repos', 'bogus'], repo.stampCloudExec);
    assert.equal(res.code, 2, `expected exit 2\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(res.stderr, /unknown cloudRepos key `bogus`/);
    repo.g('fetch', '-q', 'origin', 'master');
    const body = repo.g('show', 'origin/master:docs/superpowers/plans/ready/1000-Other-foo.md');
    assert.doesNotMatch(body, /cloudRepos/);
    assert.doesNotMatch(body, /^cloudExec:/m);
  } finally {
    repo.cleanup();
  }
});

test('stamp-cloud-exec: bare stamps leave an existing cloudRepos key untouched (independent axes)', () => {
  // Mirrors the cloudEnv survival test above, same chain shape and same caveat: every step
  // must CHANGE content, because an idempotent same-value restamp has nothing to commit and
  // errors (pre-existing stamp-lib behavior, deliberately not exercised here).
  // true --repos hobby-main → false --reason (bare) → true (bare): the extra-repo routing
  // must survive both, or a cloudExec flip would silently strand the plan un-clonable.
  const repo = makeIsolatedRepo();
  try {
    let res = runStamp(repo.dir, ['1000', 'true', '--repos', 'hobby-main'], repo.stampCloudExec);
    assert.equal(res.code, 0, `repos stamp failed\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    res = runStamp(
      repo.dir,
      ['1000', 'false', '--reason', 'blocker appeared', '--rubric', '5'],
      repo.stampCloudExec,
    );
    assert.equal(res.code, 0, `false stamp failed\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    let body = repo.g('show', 'origin/master:docs/superpowers/plans/ready/1000-Other-foo.md');
    assert.match(body, /^cloudExec: false$/m);
    assert.match(body, /^cloudRepos: hobby-main$/m); // routing survived the false stamp
    assert.match(body, /^> 📦 \*\*cloudRepos: hobby-main\*\* —/m); // and so did its banner…
    assert.match(body, /^> ☁️ \*\*cloudExec: false\*\* — blocker appeared$/m); // …beside the other slot
    res = runStamp(repo.dir, ['1000', 'true'], repo.stampCloudExec);
    assert.equal(res.code, 0, `bare restamp failed\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    body = repo.g('show', 'origin/master:docs/superpowers/plans/ready/1000-Other-foo.md');
    assert.match(body, /^cloudExec: true$/m);
    assert.match(body, /^cloudRepos: hobby-main$/m); // …and the bare true restamp
    assert.match(body, /^> 📦 \*\*cloudRepos: hobby-main\*\* —/m);
    assert.doesNotMatch(body, /☁️/); // the false banner was stripped, the 📦 one was not
  } finally {
    repo.cleanup();
  }
});

test('scanGatedPaths: a cloudRepos banner is EXEMPT — the tool never refuses by citing its own banner', () => {
  // sonnet-review finding, plan 2577. Only CLOUD_REASON_RX was exempt, so a cloudRepos banner
  // whose text happened to carry a `.claude/`/`.husky/` token made the NEXT plain `true` restamp
  // REFUSE, citing a line this tool wrote itself — the same self-citation bug the cloudExec
  // exemption exists to prevent.
  const withRepoBanner = [
    '---',
    'stage: specced',
    '---',
    '',
    '> 🟩 **SEED-WRITE: NO**',
    '> 📦 **cloudRepos: hobby-main** — clone it; see .claude/settings.json for the token wiring.',
    '',
    '## Problem',
    'Nothing here declares a gated file surface.',
  ].join('\n');
  assert.equal(findClaudeDirReference(withRepoBanner), null);
  // A REAL declaration elsewhere in the body must still be caught — the exemption is scoped to
  // the banner line, it does not blind the scanner.
  assert.ok(findClaudeDirReference(`${withRepoBanner}\n- edit .claude/hooks/foo.mjs\n`));
});

test('upsertBannerBy: a new banner lands AFTER an existing one, so body order tracks stamp chronology', () => {
  // sonnet-review finding, plan 2577: the anchor loop only matched SEED-WRITE/Cost-forecast, so a
  // cloudRepos banner was spliced AHEAD of a cloudExec banner written moments earlier.
  const base = [
    '---',
    'stage: specced',
    '---',
    '',
    '> 🟩 **SEED-WRITE: NO**',
    '',
    '## Problem',
  ].join('\n');
  const withExec = upsertCloudExecReason(base, 'blocked on something');
  const both = upsertCloudReposBanner(withExec, ['hobby-main']);
  const execAt = both.split('\n').findIndex((l) => /\*\*cloudExec:/.test(l));
  const reposAt = both.split('\n').findIndex((l) => /\*\*cloudRepos:/.test(l));
  assert.ok(execAt >= 0 && reposAt >= 0, 'both banners present');
  assert.ok(reposAt > execAt, `cloudRepos (${reposAt}) must follow cloudExec (${execAt})`);
});

// Strict argv refusals run before repository lookup or any write.
import { spawnSync as spawnStrictCli } from 'node:child_process';
import { fileURLToPath as strictCliPath } from 'node:url';
test('stamp-cloud-exec: strict grammar refuses malformed argv before writes', () => {
  const cases = [
    [[], 'at least 2'],
    [['1000', 'true', 'extra'], 'at most 2'],
    [['1000', 'true', '--typo', 'x'], 'unknown flag'],
    [['1000', 'true', '--env'], 'missing its value'],
  ];
  for (const [argv, message] of cases) {
    const result = spawnStrictCli(
      process.execPath,
      [strictCliPath(new URL('./stamp-cloud-exec.mjs', import.meta.url)), ...argv],
      { encoding: 'utf8' },
    );
    assert.equal(result.status, 2, `${JSON.stringify(argv)}: ${result.stderr}`);
    assert.ok(result.stderr.includes(message), `${JSON.stringify(argv)}: ${result.stderr}`);
    assert.ok(result.stderr.includes('usage:'), result.stderr);
  }
});

// ── plan 6197: the cloudExecRubric stamp (S2) and the stamp-time word-check warning (S4) ──

// The verdict bullet of plan 6170 that the drain's word check matched (plans-ref 2f81e554d95)
// and the reworded one that cleared it (02dde12ca2d).
const OLD_6170 =
  "- **cloudExec: true.** Code, fixture tests, one seed correction and a sweep over stored data. The live `find-social-pages.py --ids item-1497` run needs the operator's logged-in chrome-fb profile or a paid Apify read; it is carved out of acceptance for plan 6153 or the next logged-in pass.";
const NEW_6170 =
  '- **cloudExec: true.** Code, fixture tests, one seed correction and a sweep over stored data. The live `find-social-pages.py --ids item-1497` run needs the chrome-fb Facebook profile or a paid Apify read; it is carved out of acceptance for plan 6153 or the next logged-in pass.';
const OPERATOR_GATE_LINE = 'The work is account-gated until the export arrives.';
const withLine = (line, fm = '') =>
  DEFAULT_BODY.replace('seedWrite: false', `seedWrite: false${fm}`).replace(
    'Body.',
    `## Spec-pass verdict\n\n${line}`,
  );

test('6197: a false stamp with --rubric 6-yes writes cloudExecRubric: [6-yes]', () => {
  const { axis } = buildCloudExecAxis('false', { reason: '#6: a yes', rubric: '6-yes' });
  const out = axis.mutateBody(DEFAULT_BODY);
  assert.match(out, /^cloudExecRubric: \[6-yes\]$/m);
  assert.match(out, /^cloudExec: false$/m);
  const multi = buildCloudExecAxis('false', { reason: 'x', rubric: '#6-yes, 5' }).axis;
  assert.match(multi.mutateBody(DEFAULT_BODY), /^cloudExecRubric: \[6-yes, 5\]$/m);
});

test('6197: an unknown --rubric value, a bare 6, an empty list and --rubric on a true stamp are refused', () => {
  assert.throws(
    () => buildCloudExecAxis('false', { reason: 'x', rubric: '9' }),
    /unknown cloudExec rubric value `9`/,
  );
  assert.throws(
    () => buildCloudExecAxis('false', { reason: 'x', rubric: '6' }),
    /unknown cloudExec rubric value `6`/,
  );
  assert.throws(
    () => buildCloudExecAxis('false', { reason: 'x', rubric: ' , ' }),
    /REQUIRES at least one value/,
  );
  assert.throws(
    () => buildCloudExecAxis('true', { rubric: '6-yes' }),
    /--rubric is only legal alongside a `false` stamp/,
  );
});

test('6197: a later true stamp removes cloudExecRubric; a false restamp without --rubric keeps it', () => {
  const stamped = buildCloudExecAxis('false', { reason: 'x', rubric: '6-yes' }).axis.mutateBody(
    DEFAULT_BODY,
  );
  const t = buildCloudExecAxis('true').axis.mutateBody(stamped);
  assert.doesNotMatch(t, /cloudExecRubric/);
  assert.match(t, /^cloudExec: true$/m);
  const f = buildCloudExecAxis('false', { reason: 'new reason' }).axis.mutateBody(stamped);
  assert.match(f, /^cloudExecRubric: \[6-yes\]$/m);
  assert.match(f, /cloudExec: false\*\* — new reason/);
});

test('6197: stamp-cloud-exec CLI: false --rubric 6-yes writes the key, true removes it and prints the word-check warning, an unknown value exits 2', () => {
  const repo = makeIsolatedRepo({ body: withLine(OPERATOR_GATE_LINE) });
  const path = 'origin/master:docs/superpowers/plans/ready/1000-Other-foo.md';
  try {
    let res = runStamp(
      repo.dir,
      ['1000', 'false', '--reason', '#6: a yes', '--rubric', 'nope'],
      repo.stampCloudExec,
    );
    assert.equal(res.code, 2, `${res.stdout}${res.stderr}`);
    res = runStamp(
      repo.dir,
      ['1000', 'false', '--reason', '#6: a yes', '--rubric', '6-yes'],
      repo.stampCloudExec,
    );
    assert.equal(res.code, 0, `${res.stdout}${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    assert.match(repo.g('show', path), /^cloudExecRubric: \[6-yes\]$/m);
    res = runStamp(repo.dir, ['1000', 'true'], repo.stampCloudExec);
    assert.equal(res.code, 0, `${res.stdout}${res.stderr}`);
    assert.match(res.stderr, /drain's word check will still exclude this plan/);
    repo.g('fetch', '-q', 'origin', 'master');
    assert.doesNotMatch(repo.g('show', path), /cloudExecRubric/);
  } finally {
    repo.cleanup();
  }
});

test('7011: a true stamp warns on the old 6170 sentence for loop: hitl and still stamps', (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const { axis } = buildCloudExecAxis('true');
  const body = withLine(OLD_6170, '\nloop: hitl');
  assert.doesNotThrow(() => axis.preflight(body));
  assert.equal(warn.mock.callCount(), 1);
  const msg = warn.mock.calls[0].arguments[0];
  assert.match(msg, /WARNING — stamped cloudExec: true, but the drain's word check/);
  assert.match(msg, /operator-interactive matched "operator's logged-in"/);
  assert.ok(msg.includes(OLD_6170), 'the warning quotes the matched line');
  assert.match(axis.mutateBody(body), /^cloudExec: true$/m);
});

test('7011: a true stamp still warns and names the line for a gate-reader match', (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const { axis } = buildCloudExecAxis('true');
  axis.preflight(withLine(OPERATOR_GATE_LINE));
  assert.equal(warn.mock.callCount(), 1);
  assert.ok(
    warn.mock.calls[0].arguments[0].includes(
      `operator-gated matched "account-gated" in: ${OPERATOR_GATE_LINE}`,
    ),
  );
});

test('7011: no warning for browser prose cleared by the stamp, reworded prose, operatorGated: false, or frontmatter only', (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const { axis } = buildCloudExecAxis('true');
  axis.preflight(withLine(OLD_6170));
  axis.preflight(withLine(NEW_6170, '\nloop: hitl'));
  axis.preflight(withLine(OLD_6170, '\nloop: hitl\noperatorGated: false'));
  axis.preflight(
    withLine('Code and fixture tests.', '\nloop: hitl').replace(
      'summary: Test plan for stamp-cloud-exec',
      "summary: needs the operator's logged-in chrome",
    ),
  );
  assert.equal(warn.mock.callCount(), 0);
});

test('6197 review 2: a false restamp without --rubric prints a NOTE naming the kept list', (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const stamped = buildCloudExecAxis('false', { reason: 'x', rubric: '6-yes' }).axis.mutateBody(
    DEFAULT_BODY,
  );
  buildCloudExecAxis('false', { reason: '#3: a key' }).axis.preflight(stamped);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(
    warn.mock.calls[0].arguments[0],
    /NOTE — kept the existing cloudExecRubric: \[6-yes\]/,
  );
  buildCloudExecAxis('false', { reason: '#3: a key', rubric: '3' }).axis.preflight(stamped);
  assert.equal(warn.mock.callCount(), 1);
});

// ───────────── plan 8138: a possible UI file still needs a browser-capable environment ─────────────

test('8138: assertBrowserEnvForLiveCheck reads the full union, a possible UI file selects a live check', () => {
  // The project registers which paths select a recipe; stand one in for the frontend source tree.
  registerLiveCheckPaths((path) => path.startsWith('frontend/src/'));
  const definiteOnly =
    '---\ncloudEnv: trusted\n---\n\n## Files this plan changes\n\n- `scripts/coord/a.mjs`\n';
  assert.doesNotThrow(() => assertBrowserEnvForLiveCheck(definiteOnly, undefined, '/repo'));
  const possibleUi =
    definiteOnly + '\n## Files this plan may change\n\n- `frontend/src/lib/akut-card.ts`\n';
  assert.throws(
    () => assertBrowserEnvForLiveCheck(possibleUi, undefined, '/repo'),
    (e) => e.fatal === true && /frontend\/src\/lib\/akut-card\.ts/.test(e.message),
  );
  assert.throws(() => assertBrowserEnvForLiveCheck(possibleUi, 'trusted', '/repo'), /live check/);
  assert.doesNotThrow(() => assertBrowserEnvForLiveCheck(possibleUi, 'webkit', '/repo'));
  assert.doesNotThrow(() => assertBrowserEnvForLiveCheck(possibleUi, 'browser', '/repo'));
  // a possible-only body (invalid on its own) still counts every path, the safe direction
  const possibleOnly =
    '---\ncloudEnv: trusted\n---\n\n## Files this plan may change\n\n- `frontend/src/lib/akut-card.ts`\n';
  assert.throws(() => assertBrowserEnvForLiveCheck(possibleOnly, undefined, '/repo'), /live check/);
});

// plan 8457 D8: a `false` stamp names its numbered reason, or the plan already carries one.
test('8457: a false stamp without --rubric is refused and writes nothing; a plan that carries the key is restamped', () => {
  const repo = makeIsolatedRepo();
  const path = 'origin/master:docs/superpowers/plans/ready/1000-Other-foo.md';
  try {
    let res = runStamp(repo.dir, ['1000', 'false', '--reason', 'why'], repo.stampCloudExec);
    assert.equal(res.code, 2, `${res.stdout}${res.stderr}`);
    assert.match(res.stderr, /--rubric/);
    assert.match(res.stderr, /6-yes/);
    repo.g('fetch', '-q', 'origin', 'master');
    assert.doesNotMatch(repo.g('show', path), /cloudExec/);
    res = runStamp(
      repo.dir,
      ['1000', 'false', '--reason', 'why', '--rubric', '5'],
      repo.stampCloudExec,
    );
    assert.equal(res.code, 0, `${res.stdout}${res.stderr}`);
    res = runStamp(repo.dir, ['1000', 'false', '--reason', 'reworded'], repo.stampCloudExec);
    assert.equal(res.code, 0, `${res.stdout}${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    assert.match(repo.g('show', path), /^cloudExecRubric: \[5\]$/m);
    assert.match(repo.g('show', path), /cloudExec: false\*\* — reworded/);
  } finally {
    repo.cleanup();
  }
});

// review 2bc9b5: the key alone is no reason; an empty or unknown list does not stand in for one.
test('8457: a false restamp needs --rubric when the stored list names no known reason', (t) => {
  t.mock.method(console, 'warn', () => {});
  const { axis } = buildCloudExecAxis('false', { reason: 'why' });
  const body = (line) => DEFAULT_BODY.replace('seedWrite: false', `seedWrite: false\n${line}`);
  for (const line of ['cloudExecRubric: []', 'cloudExecRubric:', 'cloudExecRubric: [9]'])
    assert.throws(() => axis.preflight(body(line)), /REQUIRES --rubric/, line);
  assert.doesNotThrow(() => axis.preflight(body('cloudExecRubric: [5]')));
});
