// scripts/coord/land/spine.test.mjs — plan 5282: the anti-regrowth pins for the merge-only land.
//
// NEW-FILE JUSTIFICATION (CLAUDE.md § a new scripts/*.test.mjs FILE requires one): the name-pair
// of a genuinely new module pairing — spine.mjs has had no name-paired test file of its own, and
// these pins are about the land core as a WHOLE (spine.mjs + done-worktree.mjs + the core modules
// they import), which no existing test file owns.
//
// WHAT THIS PINS. Plan 5282 made a land a merge: no test runner and no rebase anywhere on its path,
// and one land timeout (1800 s). The deletions are only durable if regrowth fails a test, so:
//   1. no land core module imports a test-gate / chunk / fit / test-proof / test-queue module, and
//      rebase-sync.mjs exports none of the sync/rebase machinery it used to carry;
//   2. no land core module spawns `git rebase`, vitest, pytest, `node --test`, the production
//      build or the mobile gate;
//   3. the dry-run trace of a free-lane land shows no gate or rebase step, only the merge path;
//   4. the live-check seam stays ADVISORY (its check always answers ok, and its code is not a
//      real halt seam);
//   5. the land timeout is ONE number, 1800, everywhere it is spelled.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripJsCommentsAndStrings } from '../write-lint-common.mjs';
import * as L from '../done-worktree-lib.mjs';
import * as boardLib from '../board-lib.mjs';
import * as batchPaths from '../batch-paths.mjs';
import * as blockedByLib from '../blocked-by-lib.mjs';
import * as buildIndexLib from '../build-index-lib.mjs';
import { importPlanStore } from '../plan-store-ref.mjs';
import { makeCloseOutVerifyRepo } from '../../test-helpers/done-worktree-fixtures.mjs';
import { archiveBatchMembers, closeOut, sealCloseOutMergeTree } from './close-out.mjs';
import { SeamExit, isSeamExit } from './seam-exit.mjs';
import { DEFAULTS, loadCoordConfig } from '../coord-config.mjs';
import { LAND_TIMEOUT_CEILING_MS } from '../heavy-work.mjs';
import { judgeLandRefusals } from '../cloud-land-lib.mjs';
import * as rebaseSync from './rebase-sync.mjs';
import { planExistsAtLand } from './preflight.mjs';
import { planIdInTree } from '../review-markers.mjs';
import {
  batchMemberAdvisories,
  initialLandState,
  landTimeoutVerdict,
  mergeTestFetchFailedReason,
  preQueueMergeTest,
  settleMainBeforeReexec,
} from './spine.mjs';

const { SEAM, EXIT, seamShortReason } = L;
const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPTS = resolve(HERE, '../..');
const REPO = resolve(SCRIPTS, '..');

// The land core: the command file, every non-test module beside this one, and the two libraries
// the spine owns outright.
const CORE = [
  join(SCRIPTS, 'done-worktree.mjs'),
  join(SCRIPTS, 'coord', 'done-worktree-lib.mjs'),
  join(SCRIPTS, 'coord', 'land-lib.mjs'),
  ...readdirSync(HERE)
    .filter((f) => f.endsWith('.mjs') && !f.endsWith('.test.mjs'))
    .map((f) => join(HERE, f)),
];
const codeOf = (file) =>
  stripJsCommentsAndStrings(readFileSync(file, 'utf8'), { blankStrings: false });

const IMPORT_RX = /(?:^|\n)\s*(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]/g;
const FORBIDDEN_MODULE = [
  /(?:^|-)gates?(?:-|\.mjs$)/, // gates-runner, gates-core, land-gates, land-gate-*
  /chunk/,
  /(?:^|-)fit(?:-|\.mjs$)/, // fit-check, land-fit
  /test-proof/,
  /run-land-tests/,
  /battery-/, // battery-ledger, battery-lock, battery-pass-cache, battery-definitions
  /select-battery-tests/,
  /test-queue/,
  /queued-run/,
  /pass-cache/,
];

test('plan 5282: no land core module imports a test-gate, chunk, fit, proof or test-queue module', () => {
  const hits = [];
  for (const file of CORE) {
    for (const m of codeOf(file).matchAll(IMPORT_RX)) {
      const name = basename(m[1]);
      if (FORBIDDEN_MODULE.some((rx) => rx.test(name)))
        hits.push(`${basename(file)} imports ${m[1]}`);
    }
  }
  assert.deepEqual(hits, [], 'a land runs no tests — these imports bring test machinery back');
});

test('plan 5282: rebase-sync.mjs carries no sync/rebase machinery any more', () => {
  for (const gone of [
    'tryRebase',
    'trySkipSync',
    'logSyncSkipped',
    'syncPushEnv',
    'syncPushLedger',
    'landPrepMarker',
    'landSpecMarker',
    'armDryRebasedTip',
    'headShaAfterGate',
    'prepPassEndSha',
    'prepMarkerStampSha',
    'SYNC_SITE',
    // plan 5729: the land snapshot pins these once; their per-site re-derivations are gone.
    'changedFiles',
    'mergeBaseRef',
    'originMasterTip',
    'remoteBranchTip',
  ])
    assert.equal(rebaseSync[gone], undefined, `rebase-sync.mjs must not export ${gone}`);
  // what it keeps: the pure git reads the merge-only preflight needs, and the push trigger env
  // gpt-review.mjs imports.
  for (const kept of ['worktreeHeadSha', 'isAncestor', 'pushTriggerEnv'])
    assert.equal(typeof rebaseSync[kept], 'function', `rebase-sync.mjs keeps ${kept}`);
});

const FORBIDDEN_SPAWN = [
  // a git argv whose subcommand is rebase (`['rebase', ...]` or `['-C', dir, 'rebase', ...]`); the bare
  // word as a VALUE (worktreeMutationKind's 'rebase' state name) is not a spawn.
  [/\[\s*(?:['"]-C['"]\s*,\s*[^,\]]+,\s*)?['"]rebase['"]/, 'git rebase'],
  [/['"]vitest['"]/, 'vitest'],
  [/['"]pytest['"]/, 'pytest'],
  [/\[\s*['"]--test['"]|['"]node --test/, 'node --test'],
  [/@vetapp\/frontend['"]\s*,\s*['"]build['"]|next build/, 'the production build'],
  [/verify:mobile|verify-mobile-gate/, 'the mobile gate'],
];

test('plan 5282: no land core module spawns git rebase, a test runner, the build or the mobile gate', () => {
  const hits = [];
  for (const file of CORE) {
    const code = codeOf(file);
    for (const [rx, what] of FORBIDDEN_SPAWN)
      if (rx.test(code)) hits.push(`${basename(file)}: ${what}`);
  }
  assert.deepEqual(hits, []);
});

test('plan 5282: a dry-run free-lane land is the merge path and nothing else', () => {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([k]) => !k.startsWith('DW_') && !k.startsWith('LAND_') && k !== 'CLAUDE_CODE_REMOTE',
    ),
  );
  const r = spawnSync(
    process.execPath,
    [join(SCRIPTS, 'done-worktree.mjs'), '5282-spine-pin', '--dry-run'],
    { cwd: REPO, env, encoding: 'utf8', timeout: 120_000 },
  );
  const out = `${r.stdout || ''}${r.stderr || ''}`;
  assert.equal(r.status, 0, out);
  assert.match(out, /merge test clean/, 'the pre-queue merge test ran');
  assert.match(out, /landing-queue\.mjs enqueue 5282-spine-pin/);
  assert.match(out, /merge --no-ff origin\/worktree-5282-spine-pin/);
  const iTest = out.indexOf('merge test clean');
  const iQueue = out.indexOf('landing-queue.mjs enqueue');
  const iMerge = out.indexOf('merge --no-ff');
  assert.ok(iTest < iQueue && iQueue < iMerge, 'merge test → queue → merge, in that order');
  for (const [rx, what] of [
    [/\brebase\b/, 'a rebase'],
    [/vitest|pytest|node --test|run-land-tests/, 'a test run'],
    [/frontend build|next build|verify-mobile|verify:mobile/, 'the build or mobile gate'],
    [/battery|chunk|prep-gate|gatesProven/i, 'a gate step'],
  ])
    assert.doesNotMatch(out, rx, `the dry-run trace shows ${what}`);
});

test('plan 5282: the land timeout is ONE number — 1800 s everywhere it is spelled', () => {
  assert.equal(DEFAULTS.land.localTimeoutSeconds, 1800, 'coord-config core default');
  assert.equal(
    loadCoordConfig(REPO).land.localTimeoutSeconds,
    1800,
    'the resolved config the land arms its own deadline from (this repo sets no override)',
  );
  assert.equal(LAND_TIMEOUT_CEILING_MS, 1800 * 1000, 'the heavy-work marker ceiling');
  const [refusal] = judgeLandRefusals({
    changedPaths: [],
    planContent: '---\npriority: high\n---\n',
    slug: 'x',
  });
  // plan 5397: the land arms its own deadline, so the printed command carries no prefix.
  assert.match(refusal.reason, /`node scripts\/done-worktree\.mjs x`/);
  assert.doesNotMatch(refusal.reason, /timeout \d/);
});

// A dry-run land of `slug` with only `extra` set on top of a scrubbed environment.
function dryLand(slug, extra = {}) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([k]) => !k.startsWith('DW_') && !k.startsWith('LAND_') && k !== 'CLAUDE_CODE_REMOTE',
    ),
  );
  const r = spawnSync(process.execPath, [join(SCRIPTS, 'done-worktree.mjs'), slug, '--dry-run'], {
    cwd: REPO,
    env: { ...env, ...extra },
    encoding: 'utf8',
    timeout: 120_000,
  });
  return { status: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
}

test('review 77671d: a FAILED merge-test fetch halts COORD_CONTENTION before the queue, never a pass', () => {
  const { status, out } = dryLand('5282-fetch-pin', { DW_FAKE_MERGE_TEST: 'fetch-failed' });
  assert.equal(status, 22, out);
  assert.match(out, /HANDOFF:COORD_CONTENTION/);
  assert.match(out, /git fetch origin master worktree-5282-fetch-pin` FAILED/);
  assert.doesNotMatch(out, /merge test clean/, 'a failed fetch is not reported clean');
  assert.doesNotMatch(out, /landing-queue\.mjs enqueue/, 'the land never takes a queue slot');
  assert.match(out, /landing-queue\.mjs dequeue 5282-fetch-pin/, 'a retained slot is released');
});

test('review 77671d: a failed fetch on a CLOUD land is contention, so it stamps nothing', () => {
  const { status, out } = dryLand('5282-fetch-pin', {
    CLAUDE_CODE_REMOTE: 'true',
    DW_FAKE_MERGE_TEST: 'fetch-failed',
    DW_FAKE_CLOUD_HANDOFF: '1',
  });
  assert.equal(status, 22, out);
  assert.doesNotMatch(out, /edit-plan\.mjs/);
});

test('review 77671d: mergeTestFetchFailedReason names the fetch, its error and the bare re-run', () => {
  const err = Object.assign(new Error('Command failed'), {
    stderr: 'fatal: unable to access remote\nfatal: Could not read from remote repository.\n',
  });
  const reason = mergeTestFetchFailedReason('worktree-1-x', '1-x', err);
  assert.match(reason, /git fetch origin master worktree-1-x` FAILED/);
  assert.match(reason, /Could not read from remote repository/);
  assert.match(reason, /`node scripts\/done-worktree\.mjs 1-x`/);
  assert.match(mergeTestFetchFailedReason('b', 's', null), /\(unknown error\)/);
});

const STAMP_RX =
  /DRY node scripts\/edit-plan\.mjs 5282 --find \nlandCloudExec: true\n --replace \nlandCloudExec: false\n/;

test('review e4618e: a CLOUD hand-off land whose merge test conflicts stamps landCloudExec: false', () => {
  const { status, out } = dryLand('5282-stamp-pin', {
    CLAUDE_CODE_REMOTE: 'true',
    DW_FAKE_MERGE_TEST: 'conflict',
    DW_FAKE_MERGE_TEST_FILES: 'a.txt',
    DW_FAKE_CLOUD_HANDOFF: '1',
  });
  assert.equal(status, 17, out);
  assert.match(out, STAMP_RX);
  assert.ok(out.search(STAMP_RX) < out.indexOf('HANDOFF:LAND_BLOCKED'), 'stamped before the halt');
  assert.match(out, /no cloud drain will take the land again/, 'the halt reason says so');
});

test('review e4618e: a LOCAL land whose merge test conflicts stamps nothing', () => {
  const { status, out } = dryLand('5282-stamp-pin', {
    DW_FAKE_MERGE_TEST: 'conflict',
    DW_FAKE_MERGE_TEST_FILES: 'a.txt',
    DW_FAKE_CLOUD_HANDOFF: '1',
  });
  assert.equal(status, 17, out);
  assert.doesNotMatch(out, /edit-plan\.mjs/);
  assert.doesNotMatch(out, /landCloudExec: false/);
});

test('review e4618e: a CLOUD hand-off land that conflicts AT THE HEAD stamps landCloudExec: false', () => {
  const { status, out } = dryLand('5282-stamp-pin', {
    CLAUDE_CODE_REMOTE: 'true',
    DW_FAKE_MERGE: 'conflict',
    DW_FAKE_MERGE_TEST_FILES: 'a.txt',
    DW_FAKE_CLOUD_HANDOFF: '1',
  });
  assert.equal(status, 17, out);
  assert.match(out, /merge test clean/, 'the pre-queue test passed; the conflict is at the head');
  assert.match(out, STAMP_RX);
  assert.ok(out.search(STAMP_RX) < out.indexOf('HANDOFF:LAND_BLOCKED'), 'stamped before the halt');
  assert.match(out, /no cloud drain will take the land again/);
});

test('review e4618e: a LOCAL land that conflicts AT THE HEAD stamps nothing', () => {
  const { status, out } = dryLand('5282-stamp-pin', {
    DW_FAKE_MERGE: 'conflict',
    DW_FAKE_MERGE_TEST_FILES: 'a.txt',
    DW_FAKE_CLOUD_HANDOFF: '1',
  });
  assert.equal(status, 17, out);
  assert.doesNotMatch(out, /edit-plan\.mjs/);
});

// ONE file-level bind of the land container (bindLandDeps refuses a second bind in a process);
// each test swaps the members it needs through `h` and restores it in a finally.
const { bindLandDeps, LAND_DEPS_GROUPS } = await import('./deps.mjs');
const recoverMergeTree = () => null;
const h = {
  dry: false,
  gitMain: () => '',
  settle: () => ({}),
  mergeTest: () => ({ clean: true }),
  node: () => '',
  emitSeam: () => assert.fail('unexpected halt'),
};
{
  const groups = Object.fromEntries(LAND_DEPS_GROUPS.map((name) => [name, {}]));
  groups.env = {
    get DRY() {
      return h.dry;
    },
  };
  groups.L = { ...L, planIdInTree, SPINE_REEXEC_ENV: 'DW_SPINE_REEXEC_TEST_6939' };
  Object.assign(groups, { boardLib, batchPaths, blockedByLib, buildIndexLib });
  groups.dry = { mergeTestVerdict: () => ({ clean: true }) };
  groups.spine = {
    recoverMergeTree,
    stepLog: () => {},
    emitSeam: (...a) => h.emitSeam(...a),
    resolvePlanRelForSlug: (ls, slug, opts) => {
      const id = (slug.match(/^(\d{3,})-(?![0-9])/) || [])[1];
      return id ? L.resolvePlanRelById(ls, id, opts) : L.resolvePlanRel(ls, `${slug}.md`, opts);
    },
  };
  groups.spawn = { gitMain: (...a) => h.gitMain(...a), node: (...a) => h.node(...a) };
  groups.landLib = { mergeTestOntoMaster: (...a) => h.mergeTest(...a) };
  groups.coordGit = { settleMainMirror: (...a) => h.settle(...a) };
  bindLandDeps(groups);
}

test('5285 / plan 5729: pre-queue probe merges the SNAPSHOT shas and forwards the recovery callback', () => {
  const state = { preflightTip: 'reviewed-tip' };
  Object.defineProperty(state, 'snapshot', {
    value: { branchSha: 'reviewed-tip', masterTip: 'pinned-master' },
  });
  let seen;
  h.gitMain = () => 'git-result';
  h.mergeTest = (...args) => {
    seen = args;
    return { clean: true, masterTip: 'pinned-master' };
  };
  assert.equal(preQueueMergeTest(state, '/repo', 'worktree-5285', '5285'), 'pinned-master');
  assert.deepEqual(seen.slice(0, 3), ['/repo', 'reviewed-tip', 'pinned-master']);
  assert.equal(seen[3].recoverMergeTree, recoverMergeTree);
  assert.equal(seen[3].run('/repo', []), 'git-result');
});

function runSettle({ dry = false, settle, attached = false } = {}) {
  const calls = [];
  const lines = [];
  const realWrite = process.stderr.write;
  h.dry = dry;
  h.gitMain = (_m, args) => {
    if (args[0] === 'symbolic-ref' && !attached) throw new Error('detached');
    return '';
  };
  h.settle = (...a) => {
    calls.push(a);
    return settle(...a);
  };
  process.stderr.write = (chunk) => {
    lines.push(String(chunk));
    return true;
  };
  try {
    settleMainBeforeReexec('/main');
  } finally {
    process.stderr.write = realWrite;
    h.dry = false;
  }
  return { calls, lines };
}

test('6939: a settle that left staged paths prints one line naming each and the land continues', () => {
  const { lines } = runSettle({
    settle: () => ({ leftStaged: ['a.md', 'b.md'], kept: ['k.md'], keptReasons: [] }),
  });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^done-worktree: the settle of MAIN left work in place/);
  assert.match(lines[0], /a\.md, b\.md/);
  assert.match(lines[0], /k\.md/);
  assert.match(lines[0], /land continues/);
});

test('6939: a settle that left nothing prints nothing', () => {
  const { calls, lines } = runSettle({ settle: () => ({ leftStaged: [], kept: [] }) });
  assert.equal(calls.length, 1);
  assert.deepEqual(lines, []);
});

test('6939: a refused settle prints the existing line plus each path note, and returns', () => {
  const { lines } = runSettle({
    settle: () => {
      throw Object.assign(new Error('refused\nsecond line'), {
        kept: ['gone.md'],
        keptReasons: [{ path: 'gone.md', side: 'staged', staged: '' }],
        leftStaged: ['s.md'],
      });
    },
  });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /MAIN was not settled to origin\/master before the land \(refused\)/);
  assert.doesNotMatch(lines[0], /second line/);
  assert.match(lines[0], /gone\.md: no stage-0 entry/);
  assert.match(lines[0], /s\.md/);
  assert.match(lines[0], /heal-main\.mjs/);
});

test('6939: under --dry-run no settle is called', () => {
  const { calls, lines } = runSettle({ dry: true, settle: () => ({ leftStaged: ['x'] }) });
  assert.equal(calls.length, 0);
  assert.deepEqual(lines, []);
});

test('5448: finding plan existence uses the injected current authority and propagates faults', () => {
  const readIo = () => ({ list: () => ['docs/superpowers/plans/ready/5448-Coord-current.md'] });
  assert.equal(planExistsAtLand('/fixture', '5448', { readIo }), true);
  assert.equal(planExistsAtLand('/fixture', '5449', { readIo }), false);
  assert.throws(
    () =>
      planExistsAtLand('/fixture', '5448', {
        readIo: () => {
          throw new Error('authority unavailable');
        },
      }),
    /authority unavailable/,
  );
});

test('plan 5394: land CLI grammar errors stay usage exits before any land work', () => {
  for (const [args, message] of [
    [['--typo'], /unknown flag --typo/],
    [['--wait', '--wait-chunk'], /mutually exclusive/],
    [['--prep'], /keep-hot --prep pass/],
    [['--no-rebase'], /review-time proof/],
    [['--fit-check-only'], /cloud land fit check/],
    [['--allow-landed-reversion-scope', 'path'], /nothing to release/],
    [['--resume'], /missing its value/],
  ]) {
    const r = spawnSync(
      process.execPath,
      [join(SCRIPTS, 'done-worktree.mjs'), '5394-argv', '--dry-run', ...args],
      { encoding: 'utf8', env: { ...process.env, COORD_SESSION_ID: '5394-argv-test' } },
    );
    const out = `${r.stdout || ''}${r.stderr || ''}`;
    assert.equal(r.status, 2, out);
    assert.match(out, message);
    assert.doesNotMatch(out, /landing-queue\.mjs enqueue|merge --no-ff/);
  }
});

// plan 5397 review round 1: which throw (or timer expiry) becomes LAND_TIMEOUT, and the state a
// pre-preflight expiry records.
test('plan 5397: landTimeoutVerdict — completed lands and coord contention are never a timeout', () => {
  const past = { deadlineAtMs: 1 };
  const err = new Error('git killed');
  assert.equal(landTimeoutVerdict(err, { deadline: past, fullyCompleted: false }), true);
  assert.equal(
    landTimeoutVerdict(null, { deadline: past, fullyCompleted: false, timer: true }),
    true,
  );
  assert.equal(landTimeoutVerdict(err, { deadline: past, fullyCompleted: true }), false);
  assert.equal(
    landTimeoutVerdict(null, { deadline: past, fullyCompleted: true, timer: true }),
    false,
  );
  const contention = Object.assign(new Error('dirt'), { coordContention: true });
  assert.equal(landTimeoutVerdict(contention, { deadline: past, fullyCompleted: false }), false);
  assert.equal(landTimeoutVerdict(err, { deadline: null, fullyCompleted: false }), false);
  const future = { deadlineAtMs: Date.now() + 60_000 };
  assert.equal(landTimeoutVerdict(err, { deadline: future, fullyCompleted: false }), false);
  // review round 2: the timer firing IS the expiry — a clock a millisecond short never swallows it.
  assert.equal(
    landTimeoutVerdict(null, { deadline: future, fullyCompleted: false, timer: true }),
    true,
  );
  // review round 3: a thrown falsy value before the deadline is the real failure, not a timeout.
  assert.equal(landTimeoutVerdict(null, { deadline: future, fullyCompleted: false }), false);
});

test('plan 5397: initialLandState names the slug and MAIN so a preflight expiry writes its sidecar', () => {
  const parse = (argv) => ({ slug: argv[0] });
  assert.deepEqual(initialLandState(['5397-x'], { parse, resolveMain: () => '/main' }), {
    slug: '5397-x',
    main: '/main',
  });
  const boom = () => {
    throw new Error('no');
  };
  assert.deepEqual(initialLandState(['x'], { parse: boom, resolveMain: () => '/m' }), {});
});

test('plan 5282: advisory live-check has no halt seam', () => {
  assert.equal(SEAM.LIVE_CHECK, undefined);
});

test('plan 7531: advisory acceptance-check has no halt seam', () => {
  assert.equal(SEAM.ACCEPTANCE_CHECK, undefined);
});

test('plan 8300: a failing read for one batch member keeps the other warnings and throws nothing', () => {
  const seen = [];
  const texts = batchMemberAdvisories({
    members: ['701', 702, '703', '704'],
    readPlanText: (id) => {
      if (id === '701') throw new Error('store read failed');
      return `body of ${id}`;
    },
    advise: (args) => {
      seen.push(args);
      if (args.memberId === '703') throw new Error('git failed');
      return args.memberId === '704' ? null : `warning ${args.memberId}`;
    },
    shared: { wtPath: '/wt' },
  });
  assert.deepEqual(texts, ['warning 702']);
  assert.deepEqual(seen[0], {
    wtPath: '/wt',
    planText: 'body of 702',
    planId: '702',
    memberId: '702',
    range: 'origin/master..HEAD',
  });
});

test('plan 8300: a batch with no manifest has no member to warn about', () => {
  const never = () => assert.fail('no member');
  assert.deepEqual(
    batchMemberAdvisories({ members: undefined, readPlanText: never, advise: never }),
    [],
  );
});

// ── ARCHIVE_UNRESOLVED: before the queue, while the merge is sealed, after it is delivered ─────
// Real git over a temporary origin with a real plan store; only the seam and the queue tool are fakes.
const LIVE = '1508-test-plan';
const GONE = '9999-Coord-gone';
const PLANS = 'docs/superpowers/plans';

// Plans on every side of the question: live, parked, archived, and one legacy date-named file.
function filingRepo({ store = true } = {}) {
  const f = makeCloseOutVerifyRepo();
  const git = (...args) =>
    execFileSync('git', ['-C', f.main, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
  for (const rel of [
    'waiting-operator/1509-Coord-parked.md',
    'archive/1510-Infra-Filed.md',
    'archive/2026-05-17-old-style.md',
  ]) {
    mkdirSync(dirname(join(f.main, PLANS, rel)), { recursive: true });
    writeFileSync(join(f.main, PLANS, rel), '---\nsummary: x\n---\n**Status:** x\n# x\n');
  }
  git('add', '-A');
  git('commit', '-qm', 'plans');
  git('push', '-q', 'origin', 'master');
  const head = git('rev-parse', 'HEAD');
  if (store) importPlanStore(f.main, { ready: true, codeLandSha: head, owner: 'fixture' });
  return { ...f, git, head };
}

// Runs `fn` with a recording seam and queue tool; returns the halt (or null) and the queue calls.
function recordHalt(fn) {
  const nodeCalls = [];
  let halt = null;
  const realWrite = process.stdout.write;
  h.node = (...args) => void nodeCalls.push(args.join(' '));
  h.emitSeam = (code, reason, state) => {
    halt = { code, exit: EXIT[code], reason, state: structuredClone(state) };
    halt.banner = seamShortReason(code, state);
    throw new SeamExit(code, EXIT[code]);
  };
  process.stdout.write = () => true;
  try {
    fn();
  } catch (e) {
    if (!isSeamExit(e)) throw e;
  } finally {
    process.stdout.write = realWrite;
    h.node = () => '';
    h.emitSeam = () => assert.fail('unexpected halt');
  }
  return { halt, nodeCalls };
}

const landState = (slug, repo, { pins, ...extra } = {}) =>
  Object.defineProperty(
    { slug, date: '2026-12-28', promoted: [], newPlans: [], mergeSha: null, batch: null, ...extra },
    'snapshot',
    { value: pins ?? { branchSha: repo.head, masterTip: repo.head } },
  );
const batchOf = (...members) => ({ manifest: { slug: 'batch-x', members } });

function preQueue(slug, repo, { batch = null, pins, ...opts } = {}) {
  h.mergeTest = () => ({ clean: true, masterTip: repo.head });
  const state = landState(slug, repo, { batch, pins });
  return recordHalt(() => preQueueMergeTest(state, repo.main, `worktree-${slug}`, slug, opts));
}

test('plan 9127 A10: a plan or batch member that exists nowhere halts 24 at the pre-queue merge check, slot released', () => {
  const repo = filingRepo();
  try {
    for (const [slug, batch, named] of [
      [GONE, null, /plan file for id 9999 /],
      ['2026-05-18-never-was', null, /plan file for slug 2026-05-18-never-was /],
      ['batch-x', batchOf('1508', '9999'), /^batch batch-x: .*member id 9999 /],
    ]) {
      const { halt, nodeCalls } = preQueue(slug, repo, { batch });
      assert.equal(halt?.code, 'ARCHIVE_UNRESOLVED', slug);
      assert.equal(halt.exit, 24);
      assert.match(halt.reason, named);
      assert.match(halt.reason, /Nothing was pushed/);
      assert.doesNotMatch(halt.reason, /already landed|is on origin\/master/);
      assert.ok(halt.reason.includes(`\`node scripts/done-worktree.mjs ${slug}\``));
      assert.equal(halt.state.mergeSha, null);
      assert.match(halt.banner, /nothing was pushed/);
      assert.deepEqual(nodeCalls, [`landing-queue.mjs dequeue ${slug}`], 'released, not enqueued');
    }
  } finally {
    repo.cleanup();
  }
});

test('plan 9127 A10: a resolvable plan and every uncertain read pass the pre-queue check', () => {
  const repo = filingRepo();
  const passes = (label, slug, opts) => {
    const { halt, nodeCalls } = preQueue(slug, repo, opts);
    assert.equal(halt, null, `${label}: ${halt?.reason}`);
    assert.deepEqual(nodeCalls, [], label);
  };
  try {
    passes('live', LIVE);
    passes('parked', '1509-Coord-parked');
    passes('archived, other letter case', '1510-infra-filed');
    passes('legacy date name', '2026-05-17-old-style');
    passes('batch: live, parked and archived', 'batch-x', { batch: batchOf('1508', 1509, '1510') });
    passes('batch with no member list', 'batch-x', { batch: { manifest: null } });
    passes('store unreadable', GONE, {
      readSnapshot: () => {
        throw new Error('plans ref fetch failed');
      },
    });
    passes('empty listing', GONE, {
      readSnapshot: () => ({ source: 'plans', reader: { list: () => [] }, ownsPath: () => true }),
    });
    h.dry = true;
    passes('--dry-run', GONE);
  } finally {
    h.dry = false;
    repo.cleanup();
  }
});

test('plan 9127 A10: without a plan store, a plan that only the branch carries passes; a tip that is not pinned decides nothing', () => {
  const repo = filingRepo({ store: false });
  try {
    writeFileSync(join(repo.main, PLANS, 'in-progress', `${GONE}.md`), '# x\n');
    repo.git('add', '-A');
    repo.git('commit', '-qm', 'the branch adds its own plan');
    const pins = { masterTip: repo.head, branchSha: repo.git('rev-parse', 'HEAD') };
    assert.equal(preQueue(GONE, repo, { pins }).halt, null);
    assert.equal(preQueue(GONE, repo, { pins: { masterTip: repo.head } }).halt, null);
    assert.equal(preQueue(GONE, repo).halt?.code, 'ARCHIVE_UNRESOLVED');
  } finally {
    repo.cleanup();
  }
});

test('plan 9127 A10: a candidate halt reports no push and records no merge sha, single and batch, with and without a store', () => {
  for (const store of [true, false]) {
    const repo = filingRepo({ store });
    try {
      for (const [slug, batch] of [
        [GONE, null],
        ['batch-x', batchOf('9999')],
      ]) {
        const state = landState(slug, repo, { batch });
        const tree = repo.git('rev-parse', 'HEAD^{tree}');
        const { halt } = recordHalt(() =>
          sealCloseOutMergeTree({ MAIN: repo.main, tree, base: repo.head, head: repo.head }, state),
        );
        assert.equal(halt?.code, 'ARCHIVE_UNRESOLVED');
        assert.match(halt.reason, /Nothing was pushed/);
        assert.equal(halt.state.mergeSha, null, 'the provisional sha is never reported as a merge');
        assert.equal(state.mergeSha, null);
        assert.notEqual(state.closeOutSealed, true);
        assert.equal(repo.git('ls-remote', 'origin', 'master').split('\t')[0], repo.head);
      }
    } finally {
      repo.cleanup();
    }
  }
});

test('plan 9127 A10: after a verified merge the halt says merged, filing unfinished, and names both', () => {
  const repo = filingRepo();
  try {
    for (const [slug, batch] of [
      [GONE, null],
      ['batch-x', batchOf('1510', '9999')],
    ]) {
      const state = landState(slug, repo, { batch, mergeSha: repo.head, closeOutSealed: true });
      const { halt } = recordHalt(() => closeOut(repo.main, state, []));
      assert.equal(halt?.code, 'ARCHIVE_UNRESOLVED');
      assert.ok(halt.reason.includes(`The merge is on origin/master (${repo.head.slice(0, 12)})`));
      assert.match(halt.reason, /only the filing of the plan is unfinished/);
      assert.doesNotMatch(halt.reason, /Nothing was pushed/);
      assert.equal(/--finish-close-out/.test(halt.reason), !batch, 'that mode refuses a batch');
      assert.equal(halt.state.mergeSha, repo.head);
      assert.match(halt.banner, /merged, only the filing is left/);
      assert.notEqual(state.closedOut, true);
    }
  } finally {
    repo.cleanup();
  }
});

test('plan 9127 A10: a recovery pass claims a merge only when origin/master holds it', () => {
  const repo = filingRepo({ store: false });
  try {
    const unpushed = repo.git('commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'never pushed');
    for (const [mergeSha, said] of [
      [repo.head, /The merge is on origin\/master/],
      [unpushed, /could not be confirmed that origin\/master holds the merge/],
      [null, /could not be confirmed that origin\/master holds the merge/],
    ]) {
      const state = landState('batch-x', repo, { batch: batchOf('9999'), mergeSha });
      const { halt } = recordHalt(() => archiveBatchMembers(repo.main, state, ''));
      assert.match(halt.reason, said);
      assert.doesNotMatch(halt.reason, /Nothing was pushed/);
    }
  } finally {
    repo.cleanup();
  }
});

test('plan 9127 A10: a merged batch whose claims are released goes to its filing without the pre-queue check', () => {
  const { status, out } = dryLand('batch-9127-released', { DW_FAKE_ALREADY_LANDED: '1' });
  assert.equal(status, 0, out);
  assert.doesNotMatch(out, /merge test clean|ARCHIVE_UNRESOLVED|landing-queue\.mjs enqueue/);
});
