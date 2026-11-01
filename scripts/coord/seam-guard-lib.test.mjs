import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
// scripts/seam-guard-lib.test.mjs
//
// Unit coverage for the shared range-guard scaffolding's per-range allowlist read
// (plan 1737). Run by `node --test scripts/*.test.mjs` (pre-push + CI) — mirrors the
// pattern of the shared guard tests (pure functions, crafted diff text,
// no real process.exit) plus a real-temp-git-repo section (mirrors
// scripts/lint-coord-trailer.test.mjs's makeRangeRepo idiom) proving the actual
// `git show <tip>:<path>` plumbing, not just the wiring.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  loadAllowlist,
  rangeTip,
  readAllowlistForRange,
  readFileAtTip,
  makeSeamGuard,
  splitCallArgs,
  runDiffScopedGate,
  fetchRangeDiffsOrSkip,
  walkFilesUnder,
  CORPUS_SKIP_DIRS,
  isJsCommentLine,
  waiverAbove,
  printViolations,
  errText,
} from './seam-guard-lib.mjs';

const gateDiff = (text = 'first', file = 'scripts/a.mjs') =>
  `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -0,0 +1 @@\n+${text}\n`;

function fakeDiffGate(overrides = {}) {
  const logs = [];
  const errors = [];
  const reports = [];
  const options = {
    repoRoot: '/repo',
    pathspecs: ['scripts'],
    skipText: 'gate: SKIPPED',
    cleanMessage: 'gate: clean',
    inScope: (file) => file.startsWith('scripts/'),
    analyze: () => [{ line: 1, kind: 'bad' }],
    keyOf: (v) => `${v.line}:${v.kind}`,
    report: (byFile) => reports.push(byFile),
    log: (text) => logs.push(text),
    error: (text) => errors.push(text),
    ...overrides,
    git: {
      resolveGuardRanges: () => ['base..tip'],
      fetchRangeDiff: () => gateDiff(),
      readFileAtTip: () => ({ ok: true, content: 'post-image' }),
      ...overrides.git,
    },
  };
  return { options, logs, errors, reports, run: () => runDiffScopedGate(options) };
}

for (const kernel of [false, true]) {
  for (const fetchFails of [false, true]) {
    test(`${kernel ? 'kernel' : 'preamble'}: ${fetchFails ? 'fetch failure' : 'null ranges'} SKIP`, () => {
      const h = fakeDiffGate({
        git: {
          resolveGuardRanges: () => (fetchFails ? ['base..tip'] : null),
          fetchRangeDiff: () => {
            throw new Error('fetch failed');
          },
        },
      });
      const result = kernel
        ? h.run()
        : fetchRangeDiffsOrSkip('/repo', ['scripts'], h.options.skipText, h.options);
      assert.deepEqual(result, kernel ? 0 : { exitCode: 0 });
      assert.deepEqual(h.logs, [fetchFails ? 'gate: SKIPPED [fetch failed]' : 'gate: SKIPPED']);
      assert.equal(h.reports.length, 0);
    });
  }
}

test('preamble: preserves range order, argv omission and fetch arguments', () => {
  const calls = [];
  const argv = ['base..a', 'base..b'];
  const git = {
    resolveGuardRanges: (...args) => {
      calls.push(args);
      return argv;
    },
    fetchRangeDiff: (...args) => {
      calls.push(args);
      return args[1];
    },
  };
  assert.deepEqual(fetchRangeDiffsOrSkip('/repo', ['scope'], 'skip', { git }), { diffTexts: argv });
  assert.deepEqual(calls, [
    ['/repo'],
    ['/repo', argv[0], ['scope']],
    ['/repo', argv[1], ['scope']],
  ]);
  calls.length = 0;
  fetchRangeDiffsOrSkip('/repo', [], 'skip', { argv, git });
  assert.deepEqual(calls[0], ['/repo', argv]);
});

test('kernel: absent post-image skips; other read failure SKIPs the gate', () => {
  for (const absent of [true, false]) {
    const h = fakeDiffGate({
      git: { readFileAtTip: () => ({ ok: false, absent, error: new Error('read failed') }) },
    });
    assert.equal(h.run(), 0);
    assert.deepEqual(h.logs, [
      absent ? 'gate: clean' : 'gate: SKIPPED [scripts/a.mjs: read failed]',
    ]);
    assert.equal(h.reports.length, 0);
  }
});

test('kernel: analyzes each range with its added texts, caching file/tip reads and deduping by file/key', () => {
  const reads = [];
  const analyzed = [];
  const h = fakeDiffGate({
    git: {
      resolveGuardRanges: () => ['a..same', 'b..same', 'a..other'],
      fetchRangeDiff: (_, range) => gateDiff(range === 'a..same' ? 'first' : 'second'),
      readFileAtTip: (_, tip, file) => {
        reads.push([tip, file]);
        return { ok: true, content: tip };
      },
    },
    analyze: (file, content, added) => {
      analyzed.push([file, content, [...added]]);
      return [
        { line: 1, kind: 'shared' },
        { line: added.has('first') ? 2 : 3, kind: 'new' },
      ];
    },
  });
  assert.equal(h.run(), 1);
  assert.deepEqual(reads, [
    ['same', 'scripts/a.mjs'],
    ['other', 'scripts/a.mjs'],
  ]);
  assert.deepEqual(analyzed, [
    ['scripts/a.mjs', 'same', ['first']],
    ['scripts/a.mjs', 'same', ['second']],
    ['scripts/a.mjs', 'other', ['second']],
  ]);
  assert.deepEqual(
    h.reports[0].get('scripts/a.mjs').map((v) => v.line),
    [1, 2, 3],
  );
});

test('kernel: whole-file analysis judges each file/tip once', () => {
  const reads = [];
  const analyzed = [];
  const h = fakeDiffGate({
    collectTouchedFiles: () => ['docs/a.md'],
    git: {
      resolveGuardRanges: () => ['base..shaA', 'base..shaB', 'other..shaA'],
      readFileAtTip: (_, tip, file) => {
        reads.push([file, tip]);
        return { ok: true, content: tip };
      },
    },
    analyze: (file, content) => {
      analyzed.push([file, content]);
      return [{ line: 1, kind: content }];
    },
  });
  assert.equal(h.run(), 1);
  assert.deepEqual(reads, [
    ['docs/a.md', 'shaA'],
    ['docs/a.md', 'shaB'],
  ]);
  assert.deepEqual(analyzed, [
    ['docs/a.md', 'shaA'],
    ['docs/a.md', 'shaB'],
  ]);
  assert.deepEqual(
    h.reports[0].get('docs/a.md').map((v) => v.kind),
    ['shaA', 'shaB'],
  );
});

for (const wholeFile of [true, false]) {
  test(`kernel: same-tip ranges analyze ${wholeFile ? 'once per file/tip' : 'once per range with added lines'}`, () => {
    const calls = [];
    const h = fakeDiffGate({
      ...(wholeFile ? { collectTouchedFiles: () => ['scripts/a.mjs'] } : {}),
      git: {
        resolveGuardRanges: () => ['a..same', 'b..same'],
        fetchRangeDiff: (_, range) => gateDiff(range),
      },
      analyze: (...args) => {
        calls.push(args);
        return [];
      },
    });
    assert.equal(h.run(), 0);
    assert.equal(calls.length, wholeFile ? 1 : 2);
    if (!wholeFile)
      assert.deepEqual(
        calls.map((args) => [...args[2]]),
        [['a..same'], ['b..same']],
      );
  });
}

test('kernel: scope/exemption filters skip reads; identical keys in different files survive', () => {
  const reads = [];
  const h = fakeDiffGate({
    isExempt: (file) => file.endsWith('exempt.mjs'),
    git: {
      fetchRangeDiff: () =>
        ['scripts/a.mjs', 'scripts/b.mjs', 'scripts/exempt.mjs', 'other/a.mjs']
          .map((file) => gateDiff('first', file))
          .join('\n'),
      readFileAtTip: (_, tip, file) => {
        reads.push(file);
        return { ok: true, content: tip };
      },
    },
  });
  assert.equal(h.run(), 1);
  assert.deepEqual(reads, ['scripts/a.mjs', 'scripts/b.mjs']);
  assert.deepEqual([...h.reports[0].keys()], reads);
  h.options.analyze = () => [];
  assert.equal(h.run(), 0);
  assert.deepEqual(h.logs, ['gate: clean']);
});

test('kernel: whole-file collector supports a rename with no added lines', () => {
  const calls = [];
  const h = fakeDiffGate({
    collectTouchedFiles: (diff) => {
      assert.equal(diff, 'rename only');
      return ['docs/a.md'];
    },
    git: { fetchRangeDiff: () => 'rename only' },
    analyze: (...args) => {
      calls.push(args);
      return [{ line: 1, kind: 'noun' }];
    },
  });
  assert.equal(h.run(), 1);
  assert.deepEqual(calls, [['docs/a.md', 'post-image']]);
});

test('kernel: preCheck runs before resolution and may stop with its own exit code', () => {
  const order = [];
  const h = fakeDiffGate({
    preCheck: () => {
      order.push('pre');
      return 1;
    },
    git: {
      resolveGuardRanges: () => {
        order.push('resolve');
        return null;
      },
    },
  });
  assert.equal(h.run(), 1);
  assert.deepEqual(order, ['pre']);
  h.options.preCheck = () => {
    order.push('continue');
  };
  assert.equal(h.run(), 0);
  assert.deepEqual(order, ['pre', 'continue', 'resolve']);
});

test('kernel: reports advisory findings and exits zero through isBlocking', () => {
  const h = fakeDiffGate({
    isBlocking: (byFile) => {
      assert.equal(byFile.size, 1);
      return false;
    },
    advisoryMessage: 'advisory',
  });
  assert.equal(h.run(), 0);
  assert.equal(h.reports.length, 1);
  assert.deepEqual(h.errors, ['advisory']);
});

test('kernel: analyzer and range-resolution exceptions propagate rather than SKIP', () => {
  assert.throws(
    () =>
      fakeDiffGate({
        analyze: () => {
          throw new Error('analyzer');
        },
      }).run(),
    /analyzer/,
  );
  assert.throws(
    () =>
      fakeDiffGate({
        git: {
          resolveGuardRanges: () => {
            throw new Error('resolve');
          },
        },
      }).run(),
    /resolve/,
  );
});

test('waiverAbove: includeSelf, contiguous comments, blank/code stop and caller predicates', () => {
  const options = { marker: /ok:\s*\S/, isCommentLine: isJsCommentLine };
  assert.equal(waiverAbove(['code // ok: reason'], 0, { ...options, includeSelf: true }), true);
  assert.equal(waiverAbove(['code // ok: reason'], 0, { ...options, includeSelf: false }), false);
  assert.equal(waiverAbove(['// ok: reason', '/* explanation */', 'code'], 2, options), true);
  for (const separator of ['', 'code']) {
    assert.equal(waiverAbove(['// ok: reason', separator, 'code'], 2, options), false);
  }
  assert.equal(waiverAbove(['// ok: ', 'code'], 1, options), false);
  assert.equal(
    waiverAbove(['# ok: reason', 'code'], 1, {
      ...options,
      isCommentLine: (s) => s.startsWith('#'),
    }),
    true,
  );
  assert.equal(
    waiverAbove(['<!-- ok: reason -->', 'code'], 1, {
      ...options,
      isCommentLine: (s) => s.startsWith('<!--') && s.endsWith('-->'),
    }),
    true,
  );
  for (const line of [' // x', ' /* x', ' * x', ' */', '*'])
    assert.equal(isJsCommentLine(line), true);
  for (const line of ['', '# x', '<!-- x -->', '*code', 'code // x'])
    assert.equal(isJsCommentLine(line), false);
});

test('walker: repo-relative paths, all skip dirs, hidden directories, exemption and custom skips', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-walker-'));
  try {
    assert.deepEqual([...CORPUS_SKIP_DIRS].sort(), ['.venv', '__pycache__', 'node_modules']);
    for (const sub of [...CORPUS_SKIP_DIRS, '.hidden', 'nested']) {
      mkdirSync(join(dir, 'scripts', sub), { recursive: true });
      writeFileSync(join(dir, 'scripts', sub, 'a.mjs'), '');
    }
    writeFileSync(join(dir, 'scripts', 'exempt.mjs'), '');
    writeFileSync(join(dir, 'scripts', 'other.txt'), '');
    const options = {
      repoRoot: dir,
      inScope: (f) => f.endsWith('.mjs'),
      isExempt: (f) => f.endsWith('exempt.mjs'),
    };
    assert.deepEqual(walkFilesUnder('scripts', options).sort(), [
      'scripts/.hidden/a.mjs',
      'scripts/nested/a.mjs',
    ]);
    assert.equal(walkFilesUnder('scripts', { ...options, skipDirs: new Set() }).length, 5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('printer: preserves header, finding lines and separately emitted conditional advice', () => {
  const printed = [];
  const byFile = new Map([['a.mjs', [{ line: 2, text: 'source' }]]]);
  printViolations(byFile, {
    header: '\nBLOCKED\n',
    formatViolation: (v) => [`      line ${v.line}`, `        ${v.text}`],
    advice: (findings) => {
      assert.equal(findings, byFile);
      return ['\nadvice\n', 'second'];
    },
    error: (line) => printed.push(line),
  });
  assert.deepEqual(printed, [
    '\nBLOCKED\n',
    '  ✗ a.mjs',
    '      line 2',
    '        source',
    '\nadvice\n',
    'second',
  ]);
  assert.equal(errText({ stdout: 'out', stderr: 'err', message: 'message' }), 'outerrmessage');
});

// plan 338 idiom (see lint-coord-trailer.test.mjs): clear inherited GIT_* so the temp-repo
// helpers below honour `git -C <tmpdir>` even when this suite runs inside a git hook.
for (const k of [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
])
  delete process.env[k];

// ── splitCallArgs ────────────────────────────────────────────────────────────
// Moved here from assert-posix-path-assertions.mjs (plan 3974 review round 2, finding 214563) —
// assert-posix-path-assertions.mjs re-exports it under the same name, so its own test file's
// import is unaffected; this is the ONE direct test of the function at its new home. Cases
// mirror assert-posix-path-assertions.test.mjs's own coverage.

test('splitCallArgs: nesting, and commas inside strings are not separators', () => {
  const src = "foo(join(a, b), 'x,y')";
  assert.deepEqual(splitCallArgs(src, src.indexOf('(')), ['join(a, b)', "'x,y'"]);
});

test('splitCallArgs: returns null when the call does not close', () => {
  const src = 'foo(a, b';
  assert.equal(splitCallArgs(src, src.indexOf('(')), null);
});

// ── rangeTip ─────────────────────────────────────────────────────────────────

test('rangeTip: extracts the right side of a <start>..<tip> range', () => {
  assert.equal(rangeTip('abc123..def456'), 'def456');
  assert.equal(rangeTip('origin/master..HEAD'), 'HEAD');
});

test('rangeTip: a lone ref with no ".." is treated as its own tip (defensive)', () => {
  assert.equal(rangeTip('HEAD'), 'HEAD');
});

// ── readAllowlistForRange: fake _git (no real repo) ─────────────────────────

test('readAllowlistForRange: reads the allowlist at the RANGE TIP, not a shared snapshot', () => {
  // A fake _git keyed by the exact `show <tip>:<path>` spec — distinct content per tip,
  // simulating two refs whose committed allowlist content has diverged.
  const calls = [];
  const fakeGit = (repoRoot, args) => {
    calls.push(args);
    const spec = args[1]; // ['show', '<tip>:<path>']
    if (spec === 'refA:scripts/allow.txt') return 'allowed-on-a.txt\n';
    if (spec === 'refB:scripts/allow.txt') return 'allowed-on-b.txt\n';
    throw new Error(`unexpected spec: ${spec}`);
  };
  const textA = readAllowlistForRange('/repo', 'base..refA', 'scripts/allow.txt', '/fallback', {
    _git: fakeGit,
  });
  const textB = readAllowlistForRange('/repo', 'base..refB', 'scripts/allow.txt', '/fallback', {
    _git: fakeGit,
  });
  assert.equal(textA, 'allowed-on-a.txt\n');
  assert.equal(textB, 'allowed-on-b.txt\n');
  assert.deepEqual(
    calls.map((a) => a[1]),
    ['refA:scripts/allow.txt', 'refB:scripts/allow.txt'],
  );
});

test('readAllowlistForRange: falls back to the working-tree copy ONLY when the ref-read fails with a PATH-ABSENT error (plan 1752 F0: real git\'s "does not exist in" wording)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'seam-guard-fallback-'));
  try {
    const fallbackPath = join(dir, 'allow.txt');
    writeFileSync(fallbackPath, 'from-working-tree.txt\n');
    const fakeGit = () => {
      throw new Error("fatal: path 'scripts/allow.txt' does not exist in 'refWithoutAllowlist'");
    };
    const text = readAllowlistForRange(
      '/unused-repo-root',
      'base..refWithoutAllowlist',
      'scripts/allow.txt',
      fallbackPath,
      { _git: fakeGit },
    );
    assert.equal(text, 'from-working-tree.txt\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readAllowlistForRange: falls back on git\'s OTHER path-absent wording too ("exists on disk, but not in")', () => {
  const dir = mkdtempSync(join(tmpdir(), 'seam-guard-fallback2-'));
  try {
    const fallbackPath = join(dir, 'allow.txt');
    writeFileSync(fallbackPath, 'from-working-tree-2.txt\n');
    const fakeGit = () => {
      throw new Error("fatal: path 'scripts/allow.txt' exists on disk, but not in 'refX'");
    };
    const text = readAllowlistForRange(
      '/unused-repo-root',
      'base..refX',
      'scripts/allow.txt',
      fallbackPath,
      { _git: fakeGit },
    );
    assert.equal(text, 'from-working-tree-2.txt\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readAllowlistForRange: propagates the error when BOTH the (path-absent) ref-read and the fallback fail (the allowlist-unreadable degrade path)', () => {
  const fakeGit = () => {
    throw new Error("fatal: path 'scripts/allow.txt' does not exist in 'refX'");
  };
  assert.throws(() =>
    readAllowlistForRange(
      '/unused-repo-root',
      'base..refX',
      'scripts/allow.txt',
      '/does/not/exist/allow.txt',
      { _git: fakeGit },
    ),
  );
});

// ── readFileAtTip: the ONE shared `git show <tip>:<path>` read + classification
// (plan 1752 adjudicated fix-pass [2]) both readAllowlistForRange and
// assert-price-gates-single-site's readPyFileAtTip consume ─────────────────────

test('readFileAtTip: returns { ok: true, content } with the blob committed at the tip', () => {
  const fakeGit = (repoRoot, args) => {
    assert.deepEqual(args, ['show', 'refA:scripts/allow.txt']);
    return 'committed-content\n';
  };
  const res = readFileAtTip('/repo', 'refA', 'scripts/allow.txt', { _git: fakeGit });
  assert.deepEqual(res, { ok: true, content: 'committed-content\n' });
});

test('readFileAtTip: classifies a PATH-ABSENT git-show miss as { ok: false, absent: true } (both stable wordings)', () => {
  for (const wording of [
    "fatal: path 'scripts/allow.txt' does not exist in 'refA'",
    "fatal: path 'scripts/allow.txt' exists on disk, but not in 'refA'",
  ]) {
    const fakeGit = () => {
      throw new Error(wording);
    };
    const res = readFileAtTip('/repo', 'refA', 'scripts/allow.txt', { _git: fakeGit });
    assert.equal(res.ok, false);
    assert.equal(res.absent, true, `wording must classify as absent: ${wording}`);
    assert.ok(res.error instanceof Error);
  }
});

test('readFileAtTip: classifies any OTHER git-show failure as transient ({ ok: false, absent: false }), never throws', () => {
  const boom = new Error('fatal: unable to read tree object (simulated index.lock contention)');
  const fakeGit = () => {
    throw boom;
  };
  const res = readFileAtTip('/repo', 'refA', 'scripts/allow.txt', { _git: fakeGit });
  assert.equal(res.ok, false);
  assert.equal(res.absent, false);
  assert.equal(res.error, boom, "the original error is preserved for the caller's policy");
});

// ── plan 1752 F0: transient (non-path-absent) git-show failures fail OPEN by
// SKIPPING the range — they must NEVER substitute the working tree ────────────

test('readAllowlistForRange: F0 — a TRANSIENT git-show failure (index.lock contention, not path-absent) THROWS instead of silently reading the working tree', () => {
  const dir = mkdtempSync(join(tmpdir(), 'seam-guard-transient-'));
  try {
    const fallbackPath = join(dir, 'allow.txt');
    // If the fix regressed to the pre-1752 catch-all fallback, it would wrongly
    // RETURN this content instead of throwing — the load-bearing assertion below is
    // that it throws, not that some detail string matches.
    writeFileSync(fallbackPath, 'WRONG-REF-CONTENT-must-not-be-substituted.txt\n');
    const fakeGit = () => {
      throw new Error('fatal: unable to read tree object (simulated index.lock contention)');
    };
    let caught;
    try {
      readAllowlistForRange('/unused-repo-root', 'base..refX', 'scripts/allow.txt', fallbackPath, {
        _git: fakeGit,
      });
      assert.fail('expected readAllowlistForRange to throw on a transient git-show failure');
    } catch (e) {
      caught = e;
    }
    assert.equal(caught.transientGitShow, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── plan 1752 F1: no-argv manual invocation reads the WORKING TREE; an argv-
// supplied push range keeps the COMMITTED-ref read ─────────────────────────────

test("readAllowlistForRange: F1 — isManualFallback:true reads the working tree directly, never calling _git at all (a no-argv manual invocation judges the dev's own intended next push)", () => {
  const dir = mkdtempSync(join(tmpdir(), 'seam-guard-manual-'));
  try {
    const fallbackPath = join(dir, 'allow.txt');
    writeFileSync(fallbackPath, 'uncommitted-edit-on-disk.txt\n');
    const fakeGit = () => {
      throw new Error('_git must not be called when isManualFallback is true');
    };
    const text = readAllowlistForRange(
      '/unused-repo-root',
      'origin/master..HEAD',
      'scripts/allow.txt',
      fallbackPath,
      { _git: fakeGit, isManualFallback: true },
    );
    assert.equal(text, 'uncommitted-edit-on-disk.txt\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readAllowlistForRange: F1 — an argv-supplied push range (isManualFallback:false, the default) keeps reading the COMMITTED ref, ignoring a divergent working-tree copy', () => {
  const dir = mkdtempSync(join(tmpdir(), 'seam-guard-argv-'));
  try {
    const fallbackPath = join(dir, 'allow.txt');
    writeFileSync(fallbackPath, 'stale-working-tree-copy.txt\n');
    const fakeGit = (repoRoot, args) => {
      assert.equal(args[1], 'HEAD:scripts/allow.txt');
      return 'committed-at-tip.txt\n';
    };
    const text = readAllowlistForRange(
      '/unused-repo-root',
      'origin/master..HEAD',
      'scripts/allow.txt',
      fallbackPath,
      { _git: fakeGit }, // isManualFallback omitted → defaults false
    );
    assert.equal(text, 'committed-at-tip.txt\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── plan-1737 regression: two ranges with divergent committed allowlist content ──
// each judged against their OWN ref's allowlist. Composes readAllowlistForRange with
// loadAllowlist/findViolations (imported from a concrete guard) exactly as
// makeSeamGuard's restructured main() now does per range — proving the offender is
// caught on the range whose OWN allowlist lacks it, and allowed on the range whose
// OWN allowlist grants it, instead of one shared Set leaking across ranges.
const { findViolations } = makeSeamGuard({
  allowlistRelPath: 'fixture-allowlist.txt',
  scopeRules: [{ prefix: 'backend/scripts/', exts: ['.py'] }],
  violationRegex: /json\.load/,
});
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();

test("plan-1737 regression: an offender allowlisted on ref B does not slip through ref A's range, and vice versa", () => {
  // Both ranges' diffs introduce the SAME offending file/line (a direct data-file open) —
  // only the allowlist content committed at each ref's tip differs.
  const diffText = [
    'diff --git a/backend/scripts/shared-offender.py b/backend/scripts/shared-offender.py',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/backend/scripts/shared-offender.py',
    '@@ -0,0 +1,1 @@',
    '+d = json.load(open("data/items.json"))',
  ].join('\n');

  const fakeGit = (repoRoot, args) => {
    const spec = args[1];
    if (spec === 'refA:scripts/fixture-allowlist.txt') return '# nothing grandfathered\n';
    if (spec === 'refB:scripts/fixture-allowlist.txt')
      return 'backend/scripts/shared-offender.py\n';
    throw new Error(`unexpected spec: ${spec}`);
  };

  const allowlistTextA = readAllowlistForRange(
    '/repo',
    'base..refA',
    'scripts/fixture-allowlist.txt',
    '/unused-fallback',
    { _git: fakeGit },
  );
  const allowlistTextB = readAllowlistForRange(
    '/repo',
    'base..refB',
    'scripts/fixture-allowlist.txt',
    '/unused-fallback',
    { _git: fakeGit },
  );

  const violationsA = findViolations(diffText, loadAllowlist(allowlistTextA));
  const violationsB = findViolations(diffText, loadAllowlist(allowlistTextB));

  // Range A's own allowlist does NOT grandfather the file — BLOCKED on range A.
  assert.deepEqual(violationsA, ['backend/scripts/shared-offender.py']);
  // Range B's own allowlist DOES grandfather the file — clean on range B.
  assert.deepEqual(violationsB, []);

  // The pre-fix bug reused ONE shared allowlist Set across both ranges: had this test
  // instead reused allowlistTextB's Set for range A's diff (the bug's exact shape —
  // whichever ref happened to be checked out on disk "wins" for every range), the
  // offender would have wrongly slipped through range A too.
  const buggyReusedAllowlist = loadAllowlist(allowlistTextB);
  const buggyResultForRangeA = findViolations(diffText, buggyReusedAllowlist);
  assert.deepEqual(
    buggyResultForRangeA,
    [],
    "sanity check: reusing ref B's allowlist for range A reproduces the pre-fix false-negative",
  );
});

// ── makeSeamGuard's optional postFilterCandidates hook (plan 2475) ────────────
// applyPostFilter is the guard-object method main() runs per range, exported
// specifically so the hook-omitted/hook-throw contract is unit-testable without
// driving main()'s process.exit loop (main() itself, like the sibling guards'
// main()s, is only exercised via a manual sanity run — see plan 2475's Work #4).

function makeDummyGuard(config = {}) {
  return makeSeamGuard({
    allowlistRelPath: 'dummy-allowlist.txt',
    scopeRules: [{ prefix: 'backend/scripts/', exts: ['.py'] }],
    violationRegex: /dummy/,
    skipMessage: 'dummy: SKIPPED',
    cleanMessage: () => 'dummy: clean',
    blockHeader: 'dummy: BLOCKED',
    blockBody: [''],
    ...config,
  });
}

test('applyPostFilter: hook omitted (the default) is pass-through identity — the two existing callers stay byte-identical', () => {
  const guard = makeDummyGuard();
  const candidates = ['backend/scripts/a.py', 'backend/scripts/b.py'];
  const result = guard.applyPostFilter(candidates, {
    range: 'origin/master..HEAD',
    isManualFallback: false,
    repoRoot: '/repo',
  });
  assert.deepEqual(result, candidates);
});

test('applyPostFilter: an installed hook receives the candidates plus { range, isManualFallback, repoRoot } and can narrow them', () => {
  const seenCtx = [];
  const guard = makeDummyGuard({
    postFilterCandidates(candidates, ctx) {
      seenCtx.push(ctx);
      return candidates.filter((c) => c !== 'backend/scripts/b.py');
    },
  });
  const result = guard.applyPostFilter(['backend/scripts/a.py', 'backend/scripts/b.py'], {
    range: 'base..tip',
    isManualFallback: true,
    repoRoot: '/repo-root',
  });
  assert.deepEqual(result, ['backend/scripts/a.py']);
  assert.deepEqual(seenCtx, [
    { range: 'base..tip', isManualFallback: true, repoRoot: '/repo-root' },
  ]);
});

test('applyPostFilter: a hook throw propagates out (main() classifies this as the SKIP fail-open path, never an unhandled crash)', () => {
  const guard = makeDummyGuard({
    postFilterCandidates() {
      throw new Error('simulated transient content-read failure');
    },
  });
  assert.throws(
    () =>
      guard.applyPostFilter(['backend/scripts/a.py'], {
        range: 'r',
        isManualFallback: false,
        repoRoot: '/x',
      }),
    /simulated transient content-read failure/,
  );
});

// ── real temp git repo: proves the actual `git show <tip>:<path>` plumbing ─────

function makeDivergentAllowlistRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'seam-guard-realrepo-'));
  const g = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
  g('init', '-q', '-b', 'master');
  g('config', 'user.email', 't@t.t');
  g('config', 'user.name', 'T');
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  writeFileSync(join(dir, 'scripts', 'allow.txt'), '# baseline: nothing grandfathered\n');
  g('add', '-A');
  g('commit', '-qm', 'baseline');
  const base = g('rev-parse', 'HEAD').trim();

  // refA: allowlist stays empty.
  g('checkout', '-q', '-b', 'refA');
  writeFileSync(join(dir, 'scripts', 'allow.txt'), '# refA: still nothing grandfathered\n');
  g('add', 'scripts/allow.txt');
  g('commit', '-qm', 'refA: no grandfather');

  // refB: branched from base, allowlist GRANTS the offending path.
  g('checkout', '-q', '-b', 'refB', base);
  writeFileSync(join(dir, 'scripts', 'allow.txt'), 'backend/scripts/offender.py\n');
  g('add', 'scripts/allow.txt');
  g('commit', '-qm', 'refB: grandfather the offender');

  return { dir, g, base, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("readAllowlistForRange (real git): reads each ref tip's OWN committed allowlist content", () => {
  const r = makeDivergentAllowlistRepo();
  try {
    const textA = readAllowlistForRange(
      r.dir,
      `${r.base}..refA`,
      'scripts/allow.txt',
      join(r.dir, 'scripts', 'allow.txt'),
    );
    const textB = readAllowlistForRange(
      r.dir,
      `${r.base}..refB`,
      'scripts/allow.txt',
      join(r.dir, 'scripts', 'allow.txt'),
    );
    assert.match(textA, /nothing grandfathered/);
    assert.match(textB, /^backend\/scripts\/offender\.py/);
    assert.deepEqual([...loadAllowlist(textA)], []);
    assert.deepEqual([...loadAllowlist(textB)], ['backend/scripts/offender.py']);
  } finally {
    r.cleanup();
  }
});

test('readAllowlistForRange (real git): falls back to the working tree when the tip has no allowlist file at all', () => {
  const r = makeDivergentAllowlistRepo();
  try {
    // A tip that genuinely has no scripts/allow.txt blob: a fresh orphan branch
    // carrying an unrelated file only, so `git show <tip>:scripts/allow.txt` fails
    // and the ref-read falls back to the on-disk (working-tree) copy.
    r.g('checkout', '-q', '--orphan', 'refEmpty');
    r.g('rm', '-rf', '-q', '--cached', '.');
    writeFileSync(join(r.dir, 'placeholder.txt'), 'x\n');
    r.g('add', 'placeholder.txt');
    r.g('commit', '-qm', 'refEmpty: no scripts/allow.txt at all');

    const fallbackPath = join(r.dir, 'scripts', 'allow.txt'); // still on disk from refB checkout
    const text = readAllowlistForRange(
      r.dir,
      `${r.base}..refEmpty`,
      'scripts/allow.txt',
      fallbackPath,
    );
    // The ref-read fails (no such path at that tip) → falls back to the on-disk copy,
    // which is whatever the working tree currently has checked out.
    const onDisk = execFileSync('git', ['-C', r.dir, 'show', 'HEAD:placeholder.txt'], {
      encoding: 'utf8',
    });
    assert.equal(onDisk, 'x\n'); // sanity: confirms refEmpty is checked out
    assert.ok(text.length > 0);
  } finally {
    r.cleanup();
  }
});

test('loadAllowlist: skips comments + blanks, trims', () => {
  const txt = '# header\n\nbackend/scripts/a.py\n  backend/scripts/b.py  \n# tail\n';
  const set = loadAllowlist(txt);
  assert.equal(set.size, 2);
  assert.ok(set.has('backend/scripts/a.py'));
  assert.ok(set.has('backend/scripts/b.py'));
});
