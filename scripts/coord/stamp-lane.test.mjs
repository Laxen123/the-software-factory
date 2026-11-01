// scripts/stamp-lane.test.mjs — plan 3967 T1. Modeled on stamp-evidence.test.mjs (the
// pure-helper + subprocess/isolated-repo pattern), justified as a NEW file because stamp-lane.mjs
// is a genuinely new module (name-paired per CLAUDE.md's `scripts/*.test.mjs` rule).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isolatedRepoFactory, runTool as runStamp } from '../test-helpers/isolated-plan-repo.mjs';
import { removeFrontmatterKey, LANE_TARGETS } from './stamp-lane.mjs';

// ─────────────────────────── pure-function tests ───────────────────────────

test('LANE_TARGETS carries exactly `fast` (the one stampable lane) and `clear` (the verb that undoes it)', () => {
  assert.deepEqual(LANE_TARGETS, ['fast', 'clear']);
});

test('removeFrontmatterKey: strips the key, preserving every sibling and the block fences', () => {
  const out = removeFrontmatterKey(
    '---\nsummary: x\nlane: fast\nstage: specced\n---\n\n# T\n',
    'lane',
  );
  assert.doesNotMatch(out, /^lane:/m);
  assert.match(out, /^summary: x$/m);
  assert.match(out, /^stage: specced$/m);
  assert.equal((out.match(/^---$/gm) || []).length, 2);
});

test('removeFrontmatterKey: a body with no frontmatter block at all is returned unchanged', () => {
  const body = '# T\n\nbody, no frontmatter\n';
  assert.equal(removeFrontmatterKey(body, 'lane'), body);
});

test('removeFrontmatterKey: an already-absent key on a body WITH frontmatter is a clean no-op', () => {
  const body = '---\nsummary: x\n---\n\n# T\n';
  assert.equal(removeFrontmatterKey(body, 'lane'), body);
});

test('removeFrontmatterKey: preserves the CRLF convention of a Windows-authored body', () => {
  const body = '---\r\nsummary: x\r\nlane: fast\r\n---\r\n\r\n# T\r\n';
  const out = removeFrontmatterKey(body, 'lane');
  assert.ok(out.includes('\r\n'));
  assert.doesNotMatch(out, /^lane:/m);
});

// ─────────────────────────── subprocess / repo tests ───────────────────────────

const DEFAULT_BODY = [
  '---',
  'summary: Test plan for stamp-lane',
  'seedWrite: false',
  '---',
  '',
  '> 🟩 **SEED-WRITE: no**',
  '> 💰 **Cost forecast:** $0',
  '',
  '**Status:** 📋 READY — opened 2026-09-12.',
  '',
  '# 1000-Other-foo',
  '',
  'Body.',
  '',
].join('\n');

const makeIsolatedRepo = isolatedRepoFactory({
  prefix: 'stamplane',
  basename: '1000-Other-foo.md',
  body: DEFAULT_BODY,
  tools: { stampLane: 'stamp-lane.mjs' },
});

test('stamp-lane: stamping "fast" writes lane: fast', () => {
  const repo = makeIsolatedRepo();
  try {
    const res = runStamp(repo.dir, ['1000', 'fast'], repo.stampLane);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    const body = repo.g('show', 'origin/master:docs/superpowers/plans/ready/1000-Other-foo.md');
    assert.match(body, /^lane: fast$/m);
    assert.match(body, /^summary: Test plan for stamp-lane$/m); // siblings preserved
  } finally {
    repo.cleanup();
  }
});

test('stamp-lane: "clear" on 3967 (a copy of this plan) removes the key', () => {
  const repo = makeIsolatedRepo();
  try {
    let res = runStamp(repo.dir, ['1000', 'fast'], repo.stampLane);
    assert.equal(res.code, 0, `stamp failed\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    res = runStamp(repo.dir, ['1000', 'clear'], repo.stampLane);
    assert.equal(res.code, 0, `clear failed\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    const body = repo.g('show', 'origin/master:docs/superpowers/plans/ready/1000-Other-foo.md');
    assert.doesNotMatch(body, /^lane:/m);
    assert.match(body, /^summary: Test plan for stamp-lane$/m); // siblings preserved
  } finally {
    repo.cleanup();
  }
});

// NOTE: a stamp that resolves to BYTE-IDENTICAL content (clearing an already-absent key;
// re-stamping the exact value already on the plan) is NOT a clean no-op here — it is a
// pre-existing, shared limitation of stamp-lib.mjs's stampImpl (every stamp-<axis> tool in this
// repo shares it: the atomic commit at the end of stampImpl has nothing staged to commit and git
// itself refuses with "nothing to commit"). stamp-evidence.mjs's own name-paired test never
// exercises this shape either (its "re-stamping" test always changes VALUE, `latent` then
// `observed-live` — never the identical value twice). Out of scope for plan 3967 (stamp-lib.mjs is
// not in this plan's file allowlist) — reported as an out-of-scope observation, not fixed here.
// The supported round-trip (stamp `fast` → `clear`, a real byte change each time) is already
// covered by the "clear on 3967 (a copy of this plan) removes the key" test above.

test('stamp-lane: any other value is refused (exit 2), mutates nothing', () => {
  const repo = makeIsolatedRepo();
  try {
    const res = runStamp(repo.dir, ['1000', 'slow'], repo.stampLane);
    assert.equal(res.code, 2, `expected exit 2\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(`${res.stderr}${res.stdout}`, /invalid positional 2/);
    repo.g('fetch', '-q', 'origin', 'master');
    const body = repo.g('show', 'origin/master:docs/superpowers/plans/ready/1000-Other-foo.md');
    assert.doesNotMatch(body, /^lane:/m);
  } finally {
    repo.cleanup();
  }
});

test('stamp-lane: missing value argument prints usage (exit 2)', () => {
  const repo = makeIsolatedRepo();
  try {
    const res = runStamp(repo.dir, ['1000'], repo.stampLane);
    assert.equal(res.code, 2, `expected exit 2\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(`${res.stderr}${res.stdout}`, /usage: stamp-lane\.mjs/);
  } finally {
    repo.cleanup();
  }
});

test('stamp-lane: refuses in-progress/ and leaves a clean, unstamped tree', () => {
  const repo = makeIsolatedRepo({ startFolder: 'in-progress' });
  try {
    const res = runStamp(repo.dir, ['1000', 'fast'], repo.stampLane);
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

test('stamp-lane: --dry previews without mutating anything', () => {
  const repo = makeIsolatedRepo();
  try {
    const res = runStamp(repo.dir, ['1000', 'fast', '--dry'], repo.stampLane);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(res.stdout, /\[dry\] set lane: fast/);
    repo.g('fetch', '-q', 'origin', 'master');
    const body = repo.g('show', 'origin/master:docs/superpowers/plans/ready/1000-Other-foo.md');
    assert.doesNotMatch(body, /^lane:/m);
  } finally {
    repo.cleanup();
  }
});

test('stamp-lane: --dry on "clear" previews without mutating anything', () => {
  const repo = makeIsolatedRepo();
  try {
    let res = runStamp(repo.dir, ['1000', 'fast'], repo.stampLane);
    assert.equal(res.code, 0);
    res = runStamp(repo.dir, ['1000', 'clear', '--dry'], repo.stampLane);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(res.stdout, /\[dry\] clear lane/);
    repo.g('fetch', '-q', 'origin', 'master');
    const body = repo.g('show', 'origin/master:docs/superpowers/plans/ready/1000-Other-foo.md');
    assert.match(
      body,
      /^lane: fast$/m,
      'the earlier real stamp must still stand — --dry mutated nothing',
    );
  } finally {
    repo.cleanup();
  }
});

test('stamp-lane: --help prints usage and exits 0 without touching the repo', () => {
  const repo = makeIsolatedRepo();
  try {
    const res = runStamp(repo.dir, ['--help'], repo.stampLane);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(res.stdout, /usage: stamp-lane\.mjs/);
    assert.match(res.stdout, /fast/);
    assert.match(res.stdout, /clear/);
  } finally {
    repo.cleanup();
  }
});

// Strict argv refusals run before repository lookup or any write.
import { spawnSync as spawnStrictCli } from 'node:child_process';
import { fileURLToPath as strictCliPath } from 'node:url';
test('stamp-lane: strict grammar refuses malformed argv before writes', () => {
  const cases = [
    [[], 'at least 2'],
    [['1000', 'fast', 'extra'], 'at most 2'],
    [['1000', 'fast', '--typo', 'x'], 'unknown flag'],
  ];
  for (const [argv, message] of cases) {
    const result = spawnStrictCli(
      process.execPath,
      [strictCliPath(new URL('./stamp-lane.mjs', import.meta.url)), ...argv],
      { encoding: 'utf8' },
    );
    assert.equal(result.status, 2, `${JSON.stringify(argv)}: ${result.stderr}`);
    assert.ok(result.stderr.includes(message), `${JSON.stringify(argv)}: ${result.stderr}`);
    assert.ok(result.stderr.includes('usage:'), result.stderr);
  }
});
