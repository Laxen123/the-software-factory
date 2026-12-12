// scripts/coord/land/dry-adapters.test.mjs — the name-pair of scripts/coord/land/dry-adapters.mjs
// (plan 5362).
//
// NEW-FILE JUSTIFICATION (CLAUDE.md § a new scripts/*.test.mjs FILE requires one): the name-pair
// of a genuinely new module, dry-adapters.mjs, which no existing test file exercises; it also
// carries the plan's guard test (no production scripts module reads a DW_FAKE_* / DW_TEST_* variable
// except the adapter and the project provider).
//
// Imports only dry-adapters.mjs and a comment stripper — never done-worktree.mjs (its module load
// binds the real container; see deps.mjs § TESTING RULE). Every environment is a literal object
// handed to dryGroup, never the ambient process.env.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dryGroup } from './dry-adapters.mjs';
import { stripJsCommentsAndStrings } from '../write-lint-common.mjs';

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

// Every fake this repo's dry-run suites set, so the inert test below covers each one.
const ALL_FAKES = Object.freeze({
  DW_FAKE_ALREADY_LANDED: '1',
  DW_FAKE_ANCESTORS: 'a:b',
  DW_FAKE_BATCH_MANIFEST: '{}',
  DW_FAKE_BRANCH_TIP: 'tip',
  DW_FAKE_CARRYFORWARDS: 'x|y',
  DW_FAKE_CLOSEOUT_PUSH_REJECT: '2',
  DW_FAKE_CLOUD_HANDOFF: '1',
  DW_FAKE_COORD_FAIL: 'board.mjs:2',
  DW_FAKE_DETACHED: '1',
  DW_FAKE_DIFF: 'a.mjs',
  DW_FAKE_DISK_PRUNE_COUNT: '3',
  DW_FAKE_DISK_PRUNE_FREED_BYTES: '9',
  DW_FAKE_FINDINGS: '{}',
  DW_FAKE_FOREIGN_STACK: 'origin/worktree-x',
  DW_FAKE_HANDOFF_LAYOUT: 'sessions',
  DW_FAKE_HEARTBEAT_DAYS: '7',
  DW_FAKE_INDEX_WRITE: 'commit:1',
  DW_FAKE_LANDED_DELTA: 'a,b',
  DW_FAKE_LANDED_REVERSION: 'a',
  DW_FAKE_LAND_ATTEMPT: '{}',
  DW_FAKE_MASTER_PARENTS: 'p1,p2',
  DW_FAKE_MERGE: 'conflict',
  DW_FAKE_MERGE_TEST: 'conflict',
  DW_FAKE_MERGE_TEST_FILES: 'a.txt',
  DW_FAKE_ORIGIN_TIP: '__ERROR__',
  DW_FAKE_ORPHANED_MERGE: 'merge',
  DW_FAKE_PRIORITY: '1',
  DW_FAKE_QUEUE_POS: '{}',
  DW_FAKE_QUEUE_STATUS: '{}',
  DW_FAKE_REF_LOCK: 'commit:1',
  DW_FAKE_REMOTE_BRANCH_TIP: '__ERROR__',
  DW_FAKE_REVIEW_PROVENANCE: 'p',
  DW_FAKE_REVIEW_VERDICT: 'PASS',
  DW_FAKE_SEED_PATH: 's.json',
  DW_FAKE_SEED_SHARD_DIR: 'seed',
  DW_FAKE_SHARD_ID_PATTERN: 'x',
  DW_FAKE_UNPUSHED_MASTER: '1',
  DW_FAKE_UNPUSHED_MASTER_CLEAR_AT: '1',
  DW_FAKE_WIKI_DECISION: 'WROTE',
  DW_TEST_THROW: '1',
});

test('a real land (dry: false) is inert: no member reads env, every fake answers "unfaked"', () => {
  const reads = [];
  const env = new Proxy(ALL_FAKES, {
    get(target, key) {
      reads.push(key);
      return target[key];
    },
  });
  const g = dryGroup(env, { dry: false });
  for (const [name, fn] of Object.entries(g)) {
    if (['ancestors', 'masterParents', 'landedDelta'].includes(name)) {
      assert.deepEqual(fn(), [], `${name}: empty list`);
    } else if (name === 'nextPriority') {
      assert.equal(fn(), false);
    } else if (name === 'mergeTestVerdict') {
      assert.deepEqual(fn(), { clean: true, masterTip: null });
    } else if (name === 'mergeFault') {
      assert.equal(fn({ branch: 'b', expectedHead: 'h' }), null);
    } else if (name === 'throwAt') {
      assert.doesNotThrow(() => fn('1'));
    } else if (name === 'nodeFault') {
      assert.doesNotThrow(() => fn('board.mjs', ['remove']));
    } else if (name === 'gitMainFault') {
      assert.doesNotThrow(() => fn(['commit', '-m', 'x']));
    } else if (name === 'cloudHandoffPlan') {
      // scripted shapes the spine builds only inside its own DRY branch; nothing to read
    } else {
      assert.equal(fn(), undefined, `${name}: undefined on a real land`);
    }
  }
  assert.deepEqual(reads, [], 'the inert group never touched env');
});

test('dry: true reads lazily, so a value set after the group is built is seen', () => {
  const env = {};
  const g = dryGroup(env, { dry: true });
  assert.equal(g.diff(), undefined);
  env.DW_FAKE_DIFF = 'a.mjs,b.mjs';
  assert.equal(g.diff(), 'a.mjs,b.mjs');
  env.DW_FAKE_ANCESTORS = 'x:y,,z:w';
  assert.deepEqual(g.ancestors(), ['x:y', 'z:w']);
});

test('scripted faults keep the exact shapes the inline branches built', () => {
  const g = dryGroup(
    { DW_FAKE_MERGE: 'conflict', DW_FAKE_MERGE_TEST_FILES: ' a.txt , docs/b.md ,' },
    { dry: true },
  );
  const conflict = g.mergeFault({ branch: 'worktree-x', expectedHead: 'h' });
  assert.equal(conflict.message, 'DW_FAKE_MERGE conflict');
  assert.equal(conflict.reason, 'ephemeral-merge-conflict');
  assert.equal(conflict.conflictDetail, 'DW_FAKE_MERGE injected conflict');
  assert.deepEqual(conflict.conflictedPaths, ['a.txt', 'docs/b.md']);
  assert.deepEqual(conflict.culprits, []);
  assert.equal(conflict.pushDetail, undefined, 'only the matching detail field is set');

  const moved = dryGroup({ DW_FAKE_MERGE: 'tip-moved' }, { dry: true }).mergeFault({
    branch: 'worktree-x',
    expectedHead: null,
  });
  assert.equal(moved.reason, 'branch-tip-moved');
  assert.equal(moved.expectedHead, '<expected>');
  assert.equal(moved.actualHead, '<moved>');

  const storm = dryGroup({ DW_FAKE_MERGE: 'push-exhausted' }, { dry: true }).mergeFault({
    branch: 'b',
  });
  assert.equal(storm.reason, 'ephemeral-push-nonff-exhausted');
  assert.equal(storm.conflictDetail, undefined);

  assert.throws(
    () => dryGroup({ DW_FAKE_ORIGIN_TIP: '__ERROR__' }, { dry: true }).originTipOrThrow(),
    /^Error: DW_FAKE_ORIGIN_TIP: simulated rev-parse failure$/,
  );
  assert.equal(dryGroup({}, { dry: true }).originTipOrThrow(), undefined);
  assert.equal(
    dryGroup({ DW_FAKE_REMOTE_BRANCH_TIP: '' }, { dry: true }).remoteBranchTipOrThrow(),
    '',
  );

  assert.throws(
    () => dryGroup({ DW_TEST_THROW: '1' }, { dry: true }).throwAt('1'),
    /^Error: DW_TEST_THROW injected$/,
  );
  assert.throws(
    () => dryGroup({ DW_TEST_THROW: 'postland' }, { dry: true }).throwAt('postland'),
    /^Error: DW_TEST_THROW postland injected$/,
  );
  assert.doesNotThrow(() => dryGroup({ DW_TEST_THROW: 'postland' }, { dry: true }).throwAt('1'));

  assert.deepEqual(
    dryGroup(
      {
        DW_FAKE_MERGE_TEST: 'conflict',
        DW_FAKE_ORIGIN_TIP: 'abc',
        DW_FAKE_MERGE_TEST_FILES: 'a,b',
      },
      { dry: true },
    ).mergeTestVerdict(),
    {
      clean: false,
      masterTip: 'abc',
      files: ['a', 'b'],
      culprits: [],
      detail: 'DW_FAKE_MERGE_TEST injected conflict',
    },
  );
  assert.equal(
    dryGroup({ DW_FAKE_MERGE_TEST: 'fetch-failed' }, { dry: true }).landFetchFailed(),
    'DW_FAKE_MERGE_TEST injected fetch failure',
  );
  assert.equal(dryGroup({}, { dry: true }).landFetchFailed(), undefined);
});

test('the per-process counters: priority list, coord fail, index-write halfland', () => {
  const g = dryGroup(
    {
      DW_FAKE_PRIORITY: '0,1',
      DW_FAKE_COORD_FAIL: 'board.mjs remove:1',
      DW_FAKE_INDEX_WRITE: 'commit:halfland',
    },
    { dry: true },
  );
  assert.deepEqual([g.nextPriority(), g.nextPriority(), g.nextPriority()], [false, true, true]);

  assert.throws(() => g.nodeFault('board.mjs', ['remove', 'x']), /coord step failed \(fake\)/);
  assert.doesNotThrow(() => g.nodeFault('board.mjs', ['remove', 'x']), 'exhausted after one');

  assert.throws(() => g.gitMainFault(['commit', '-m', 'x']), /unable to write new index file/);
  assert.throws(() => g.gitMainFault(['commit', '-m', 'x']), /nothing to commit/);
  assert.doesNotThrow(() => g.gitMainFault(['commit', '-m', 'x']), 'halfland fires exactly once');
});

// ── the guard: production land modules never read a fake themselves ──────────────────────────
// Allowlist: this module (the core reader) and scripts/project/land-plugin.mjs (the project
// provider, projectDryGroup). Comments are free to name the variables; code and strings are not.
const ALLOWED = new Set(['coord/land/dry-adapters.mjs', 'project/land-plugin.mjs']);

// Scope: every non-test module under scripts/ (gpt-review 5f72f7), not only the land modules the
// plan named: the plugin's own imports (deploy, the delivery probe, merge recovery) and the child
// scripts a land spawns run inside a real land too. Test helpers are test code.
function guardedFiles(dir = SCRIPTS, files = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== 'node_modules' && e.name !== 'test-helpers') guardedFiles(p, files);
    } else if (e.name.endsWith('.mjs') && !e.name.endsWith('.test.mjs')) {
      files.push(p);
    }
  }
  return files;
}

// The lines of one module's source that name a fake in code or a string (comments are free).
// Two nets: the comment-stripped scan, and a RAW scan for the read shape itself
// (`env.DW_FAKE_…` / `env['DW_TEST_…']`), because the shared stripper can mistake a regex
// literal such as `/\//` for a `//` comment and blank the rest of its line (gpt-review 94f19a /
// d3a759). A line that is itself a comment (`//`, `/*`, ` *`) may spell the read shape freely.
const RAW_READ = /env(\.|\[['"`])DW_(FAKE|TEST)_/;
function fakeReadLines(source) {
  const raw = source.split('\n');
  const code = stripJsCommentsAndStrings(source, { blankStrings: false }).split('\n');
  return raw
    .map((line, i) => [i + 1, line.trim(), code[i] ?? ''])
    .filter(
      ([, line, stripped]) =>
        /DW_(FAKE|TEST)_/.test(stripped) || (RAW_READ.test(line) && !/^(\/\/|\*|\/\*)/.test(line)),
    )
    .map(([n, line]) => [n, line]);
}

test('the guard scanner flags a code or string read and ignores a comment (positive control)', () => {
  const src = [
    '// DW_FAKE_DIFF in a comment is fine',
    'const a = process.env.DW_FAKE_DIFF;',
    "const b = env['DW_TEST_THROW'];",
    '/* DW_FAKE_X block comment */ const c = 1;',
    'const d = /\\//.test(p) && process.env.DW_FAKE_DIFF;',
    '  // set process.env.DW_FAKE_DIFF to script the diff',
    '/**',
    ' * process.env.DW_FAKE_DIFF in a block-comment line',
    ' */',
  ].join('\n');
  assert.deepEqual(
    fakeReadLines(src).map(([n]) => n),
    [2, 3, 5],
  );
});

test('no production scripts module reads DW_FAKE_* / DW_TEST_* outside the adapter and the project provider', () => {
  const offenders = [];
  const files = guardedFiles();
  assert.ok(
    files.some((f) => f.endsWith('done-worktree.mjs')) && files.length > 100,
    'the guard actually scans the scripts tree',
  );
  for (const file of files) {
    const rel = relative(SCRIPTS, file).split('\\').join('/');
    if (ALLOWED.has(rel)) continue;
    for (const [n, line] of fakeReadLines(readFileSync(file, 'utf8'))) {
      offenders.push(`${rel}:${n}: ${line}`);
    }
  }
  assert.deepEqual(offenders, [], 'read the fake through the dry container group instead');
});
