import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
// scripts/compute-push-diff.test.mjs — plan 1287.
//
// Unit-level coverage for the stdin-parse + range-computation logic that
// scopes pre-push tier selection to the PUSHED DELTA (the commits this push
// introduces) instead of `origin/master..HEAD` (which drifts under the
// parallel-session herd as siblings land unrelated commits — the 2026-07-02
// exit-143 kill cascade this plan fixes).
//
// Exercises the exported pure functions directly with injected `revList`/`files`/`base`
// fakes (no real git), so each range branch (multi-ref union, first-push merge-base, the
// remote-sha start on every other push, merge commits contributing nothing, deleted-ref and
// coord-ref skips, the empty-stdin fallback) is asserted precisely; a real-git fixture at the end
// covers what git actually hands the hook. The hook wiring is pinned by
// scripts/hooks/pre-push.test.mjs (plan 5282).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';
import { cleanGitEnv } from '../test-helpers/clean-git-env.mjs';
import {
  parseRefLines,
  qualifyingRefs,
  computeChangedFiles,
  computeRanges,
  filesForRanges,
  isDrainStatusOnlyPush,
  isDrainStatusOnlyPushStdin,
  isSweepCheckpointOnlyPush,
  isSweepCheckpointOnlyPushStdin,
  renderStorePathRxFor,
  sweepCheckpointRxFor,
  fallbackRange,
  linearRuns,
  resolveRangeStart,
  pushPreflight,
  PREFLIGHT_PROCEED,
  PREFLIGHT_NOTHING_TO_PUSH,
  PREFLIGHT_NON_FF,
} from './compute-push-diff.mjs';

// A representative render-store regex, built the same way `main()` builds it from a
// derivedShardDirs list — used wherever a test below needs the checkpoint exemption's
// render-store half to actually match (plan 4071 T3). renderStorePathRxFor is generic (the
// caller supplies the directory list), so this fixture's own path text is arbitrary and does
// not need to match any real project's actual coord.config.json.
const RENDER_STORE_RX = renderStorePathRxFor([
  'backend/data/data-pipeline/render-fingerprints',
  'backend/data/data-pipeline/render-store',
  'backend/data/data-pipeline/removal-proposals',
]);

const Z40 = '0'.repeat(40);
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_C = 'c'.repeat(40);

// plan 5282: a fake commit walk that answers any `X..Y` with ONE commit Y whose parent is X, so
// the linear run it yields is the range itself.
const oneRun = (range) => {
  const [b, t] = range.split('..');
  return [`${t} ${b}`];
};

test('parseRefLines: parses the standard `<local-ref> <local-sha> <remote-ref> <remote-sha>` stdin protocol', () => {
  const stdin = `refs/heads/worktree-x ${SHA_A} refs/heads/worktree-x ${SHA_B}\n`;
  const refs = parseRefLines(stdin);
  assert.equal(refs.length, 1);
  assert.deepEqual(refs[0], {
    localRef: 'refs/heads/worktree-x',
    localSha: SHA_A,
    remoteRef: 'refs/heads/worktree-x',
    remoteSha: SHA_B,
  });
});

test('parseRefLines: multiple refs, blank lines, and trailing whitespace are all handled', () => {
  const stdin = `\nrefs/heads/a ${SHA_A} refs/heads/a ${SHA_B}\n\nrefs/heads/b ${SHA_B} refs/heads/b ${SHA_C}   \n`;
  const refs = parseRefLines(stdin);
  assert.equal(refs.length, 2);
  assert.equal(refs[1].localRef, 'refs/heads/b');
});

test('parseRefLines: a malformed / short line is skipped rather than crashing', () => {
  const refs = parseRefLines('garbage\nrefs/heads/a\n');
  assert.deepEqual(refs, []);
});

test('qualifyingRefs: skips coordination refs (refs/claims/*, refs/coord/*) — plan 368', () => {
  const stdin = [
    `refs/claims/1287 ${SHA_A} refs/claims/1287 ${SHA_B}`,
    `refs/coord/session-counter ${SHA_A} refs/coord/session-counter ${SHA_B}`,
    `refs/heads/worktree-x ${SHA_A} refs/heads/worktree-x ${SHA_B}`,
  ].join('\n');
  const refs = qualifyingRefs(stdin);
  assert.equal(refs.length, 1);
  assert.equal(refs[0].localRef, 'refs/heads/worktree-x');
});

test('qualifyingRefs: skips a deleted ref (all-zero local sha — nothing introduced)', () => {
  const stdin = [
    `(delete) ${Z40} refs/heads/worktree-old ${SHA_B}`,
    `refs/heads/worktree-x ${SHA_A} refs/heads/worktree-x ${SHA_B}`,
  ].join('\n');
  const refs = qualifyingRefs(stdin);
  assert.equal(refs.length, 1);
  assert.equal(refs[0].localRef, 'refs/heads/worktree-x');
});

// ── plan 5282: the range is <remote sha>..<local>, ALWAYS, except a first push ─────────────────

test('resolveRangeStart: a non-zero remote sha is the start, and the merge-base is never asked', () => {
  const base = () => {
    throw new Error('merge-base must not be computed for a non-zero remote sha');
  };
  assert.equal(resolveRangeStart(SHA_A, SHA_B, { base }), SHA_B);
});

test('resolveRangeStart: an all-zero remote sha (first push) ranges once from the merge-base', () => {
  const calls = [];
  const base = (a, b) => {
    calls.push([a, b]);
    return SHA_C;
  };
  assert.equal(resolveRangeStart(SHA_A, Z40, { base }), SHA_C);
  assert.deepEqual(calls, [['origin/master', SHA_A]]);
});

test('linearRuns: an ordinary branch is ONE run from its first parent to its tip', () => {
  assert.deepEqual(linearRuns([`c1 ${SHA_B}`, 'c2 c1', 'c3 c2']), [`${SHA_B}..c3`]);
});

test('linearRuns: a merge commit contributes nothing and splits the runs', () => {
  // c1 <- M (merge of master) <- c2: the merge is skipped, c2 starts a new run based on M.
  assert.deepEqual(linearRuns([`c1 ${SHA_B}`, 'M c1 masterTip', 'c2 M']), [
    `${SHA_B}..c1`,
    'M..c2',
  ]);
});

test('linearRuns: a range of merges only, or a root commit, yields no run', () => {
  assert.deepEqual(linearRuns(['M p1 p2']), []);
  assert.deepEqual(linearRuns(['root']), []);
});

test('computeRanges: a single real-branch ref ranges from its remote sha', () => {
  const stdin = `refs/heads/worktree-x ${SHA_A} refs/heads/worktree-x ${SHA_B}\n`;
  const asked = [];
  const ranges = computeRanges(stdin, {
    base: () => {
      throw new Error('no merge-base on a non-zero remote sha');
    },
    revList: (range) => {
      asked.push(range);
      return oneRun(range);
    },
  });
  assert.deepEqual(ranges, [`${SHA_B}..${SHA_A}`]);
  assert.deepEqual(asked, [`${SHA_B}..${SHA_A}`]);
});

test('computeRanges: a FORCE push still ranges from the old remote tip, never the merge-base', () => {
  // The old tip is not an ancestor of the new one; the commit walk (not-on-master, non-merge)
  // returns the rewritten commits, so the author re-tests exactly those.
  const stdin = `refs/heads/worktree-x ${SHA_A} refs/heads/worktree-x ${SHA_B}\n`;
  let mergeBaseAsked = false;
  const ranges = computeRanges(stdin, {
    base: () => {
      mergeBaseAsked = true;
      return SHA_C;
    },
    revList: (range) => {
      assert.equal(range, `${SHA_B}..${SHA_A}`);
      return [`r1 ${SHA_C}`, `${SHA_A} r1`];
    },
  });
  assert.equal(mergeBaseAsked, false);
  assert.deepEqual(ranges, [`${SHA_C}..${SHA_A}`]);
});

test('computeRanges: a push carrying a merge of master yields only the branch-own runs', () => {
  const stdin = `refs/heads/worktree-x ${SHA_A} refs/heads/worktree-x ${SHA_B}\n`;
  const ranges = computeRanges(stdin, {
    base: () => {
      throw new Error('no merge-base');
    },
    revList: () => [`M ${SHA_B} masterTip`, `${SHA_A} M`],
  });
  assert.deepEqual(ranges, [`M..${SHA_A}`]);
});

test('computeRanges: a new-branch push (all-zero remote sha) ranges from the merge-base', () => {
  const stdin = `refs/heads/worktree-new ${SHA_A} refs/heads/worktree-new ${Z40}\n`;
  const ranges = computeRanges(stdin, { base: () => SHA_C, revList: oneRun });
  assert.deepEqual(ranges, [`${SHA_C}..${SHA_A}`]);
});

test('computeRanges: multiple pushed refs yield their runs, deduped', () => {
  const stdin = [
    `refs/heads/a ${SHA_A} refs/heads/a ${SHA_B}`,
    `refs/heads/b ${SHA_A} refs/heads/b ${SHA_B}`,
    `refs/heads/c ${SHA_B} refs/heads/c ${SHA_C}`,
  ].join('\n');
  assert.deepEqual(computeRanges(stdin, { base: () => 'unused', revList: oneRun }), [
    `${SHA_B}..${SHA_A}`,
    `${SHA_C}..${SHA_B}`,
  ]);
});

test('computeRanges: a coord-only + delete-only mix (zero qualifying refs) returns empty — no fallback', () => {
  const stdin = [
    `refs/claims/1287 ${SHA_A} refs/claims/1287 ${SHA_B}`,
    `(delete) ${Z40} refs/heads/old ${SHA_B}`,
  ].join('\n');
  const revList = () => {
    throw new Error('must not walk');
  };
  assert.deepEqual(computeRanges(stdin, { base: () => 'unused', revList }), []);
});

test('computeRanges: empty stdin (manual/test hook invocation) falls back to the resolved merge-base range', () => {
  assert.deepEqual(computeRanges('', { base: () => 'MB', revList: oneRun }), ['MB..HEAD']);
});

test('computeRanges: empty stdin with an UNRESOLVABLE merge-base falls back to THREE-dot origin/master...HEAD, never two-dot', () => {
  const ranges = computeRanges('', {
    base: () => {
      throw new Error('no merge base');
    },
  });
  assert.deepEqual(ranges, ['origin/master...HEAD']);
  assert.equal(
    fallbackRange(() => ''),
    'origin/master...HEAD',
  );
});

test('computeChangedFiles: files come from the reader of non-merge commits over the same ranges', () => {
  const stdin = `refs/heads/worktree-x ${SHA_A} refs/heads/worktree-x ${SHA_B}\n`;
  const asked = [];
  const changed = computeChangedFiles(stdin, {
    base: () => 'unused',
    revList: oneRun,
    files: (range) => {
      asked.push(range);
      return ['docs/INDEX.md', 'b.ts', 'docs/INDEX.md'];
    },
  });
  assert.deepEqual(changed, ['b.ts', 'docs/INDEX.md']);
  assert.deepEqual(asked, [`${SHA_B}..${SHA_A}`]);
});

test('filesForRanges: unions the readers of already-resolved ranges (deduped, sorted) — no re-resolution', () => {
  const files = (range) => (range === 'x..y' ? ['b', 'a'] : ['a', 'c']);
  assert.deepEqual(filesForRanges(['x..y', 'y..z'], { files }), ['a', 'b', 'c']);
});

// ── The drain-status gate exemption (plan 3619) ─────────────────────────────
//
// The exemption is what makes the drain status channel work at all: a cloud drain's only channel
// for its own state is a successful push, and that channel sits behind the gate that can fail. It
// is granted by CONTENT — what the push actually changes — never by a flag, so the tests that
// matter are the NEGATIVE ones: a push carrying real code must not be able to ride it.

test('isDrainStatusOnlyPush: a status-only file set is exempt', () => {
  assert.equal(isDrainStatusOnlyPush(['.drain-status/3595-Infra-thing.json']), true);
  assert.equal(
    isDrainStatusOnlyPush(['.drain-status/a.json', '.drain-status/b.json']),
    true,
    'several status files in one push are still status-only',
  );
});

test('isDrainStatusOnlyPush: an EMPTY change set is NOT exempt', () => {
  // Fail-closed: "changed nothing" must fall through to the ordinary hook path, never be read as
  // "changed only status". The two existing pass-throughs already own the genuinely empty pushes
  // (coord-only, all-delete) by ref NAME, before this predicate is ever consulted.
  assert.equal(isDrainStatusOnlyPush([]), false);
  assert.equal(isDrainStatusOnlyPush(null), false);
});

test('isDrainStatusOnlyPush: ONE real-code file in the push defeats the exemption', () => {
  // The load-bearing negative. A drain that could smuggle code past the battery by attaching a
  // status file would be strictly worse than no channel at all.
  assert.equal(
    isDrainStatusOnlyPush(['.drain-status/3595-x.json', 'scripts/queue-drain.mjs']),
    false,
  );
  assert.equal(isDrainStatusOnlyPush(['.drain-status/3595-x.json', 'wiki/hot.md']), false);
  assert.equal(
    isDrainStatusOnlyPush(['.drain-status/3595-x.json', 'backend/src/data/seed/chains.json']),
    false,
  );
});

test('isDrainStatusOnlyPush: near-miss paths outside the status dir are NOT exempt', () => {
  // The regex is anchored at both ends and forbids a path separator inside the name, so neither a
  // look-alike sibling directory nor a nested path can widen the exemption.
  for (const path of [
    'drain-status/x.json', // no leading dot
    '.drain-status/x.mjs', // not JSON
    '.drain-status/nested/x.json', // nested — the writer never produces this
    'a/.drain-status/x.json', // not at the repo root
    '.drain-status/x.json.bak',
  ]) {
    assert.equal(isDrainStatusOnlyPush([path]), false, `${path} must not be exempt`);
  }
});

test('isDrainStatusOnlyPushStdin: a real status push (new branch) is exempt', () => {
  const stdin = `refs/heads/claude/status/3595-x ${SHA_A} refs/heads/claude/status/3595-x ${Z40}\n`;
  const exempt = isDrainStatusOnlyPushStdin(stdin, {
    files: () => ['.drain-status/3595-x.json'],
    base: () => SHA_C,
    revList: oneRun,
  });
  assert.equal(exempt, true);
});

test('isDrainStatusOnlyPushStdin: a heartbeat onto an EXISTING status branch is exempt', () => {
  // The fast-forward case, which is what every heartbeat after the first one actually is.
  const stdin = `refs/heads/claude/status/3595-x ${SHA_A} refs/heads/claude/status/3595-x ${SHA_B}\n`;
  const exempt = isDrainStatusOnlyPushStdin(stdin, {
    files: (range) =>
      range === `${SHA_B}..${SHA_A}` ? ['.drain-status/3595-x.json'] : ['nope.ts'],
    base: () => 'unused',
    revList: oneRun,
  });
  assert.equal(exempt, true);
});

test('isDrainStatusOnlyPushStdin: stdin with NO qualifying ref line is never exempt', () => {
  // The subtle one. `computeRanges` falls back to `origin/master..HEAD` when stdin carries no ref
  // line (a manual or test invocation of the hook). Were the exemption computed off that fallback,
  // a working tree that happens to differ from master by only a status file would skip the whole
  // battery on a push whose actual refs are unknown. Both no-ref shapes must be non-exempt even
  // when the diff itself looks perfectly status-only.
  const statusOnly = {
    files: () => ['.drain-status/3595-x.json'],
    base: () => SHA_C,
    revList: oneRun,
  };
  assert.equal(isDrainStatusOnlyPushStdin('', statusOnly), false, 'empty stdin');
  assert.equal(
    isDrainStatusOnlyPushStdin(`refs/claims/3595 ${SHA_A} refs/claims/3595 ${Z40}\n`, statusOnly),
    false,
    'coord-only stdin has no qualifying ref',
  );
  assert.equal(
    isDrainStatusOnlyPushStdin(
      `(delete) ${Z40} refs/heads/claude/status/3595-x ${SHA_B}\n`,
      statusOnly,
    ),
    false,
    'a deletion has no qualifying ref',
  );
});

test('isDrainStatusOnlyPushStdin: a push mixing a status file with code is NOT exempt', () => {
  const stdin = `refs/heads/worktree-3595-x ${SHA_A} refs/heads/worktree-3595-x ${SHA_B}\n`;
  const exempt = isDrainStatusOnlyPushStdin(stdin, {
    files: () => ['.drain-status/3595-x.json', 'scripts/hooks/pre-push.sh'],
    base: () => 'unused',
    revList: oneRun,
  });
  assert.equal(exempt, false);
});

// ── The sweep-checkpoint gate exemption (plan 3682) ─────────────────────────
//
// Twin of the drain-status exemption above, same reasoning: a cadence firing every ~25
// targets across a multi-thousand-target corpus cannot pay the full battery, so the
// exemption is granted by CONTENT — what the push actually changes — never by a flag. The
// negative tests are the ones that matter: a push carrying real code must not ride it.

test('renderStorePathRxFor: matches paths under the configured render-store dir, bounded at the next segment', () => {
  const rx = renderStorePathRxFor(['backend/data/data-pipeline/render-store']);
  assert.equal(rx.test('backend/data/data-pipeline/render-store/rec-1/x.json'), true);
  // A sibling directory sharing the prefix must NOT match — the regex requires a "/" right after
  // the configured dir, not merely a matching prefix string.
  assert.equal(rx.test('backend/data/data-pipeline/render-store-other/x.json'), false);
});

test('renderStorePathRxFor: an empty list, or a list with no render-store row, matches nothing (never throws)', () => {
  assert.equal(renderStorePathRxFor([]).test('backend/data/data-pipeline/render-store/x'), false);
  assert.equal(renderStorePathRxFor(undefined).test('anything'), false);
  assert.equal(
    renderStorePathRxFor(['backend/data/data-pipeline/render-fingerprints']).test(
      'backend/data/data-pipeline/render-store/x',
    ),
    false,
  );
});

// plan 4172: the checkpoint path is config (`sweepCheckpointPattern`), injected by the caller —
// every case below runs against this fixture pattern, never a project literal.
const SWEEP_RX = sweepCheckpointRxFor('^data/jobs/sweep-checkpoints/[^/\\\\]+\\.json$');
const onlyPush = (files, opts = {}) =>
  isSweepCheckpointOnlyPush(files, { sweepCheckpointRx: SWEEP_RX, ...opts });
const onlyPushStdin = (stdin, opts = {}) =>
  isSweepCheckpointOnlyPushStdin(stdin, { sweepCheckpointRx: SWEEP_RX, ...opts });

test('plan 4172 sweepCheckpointRxFor: no configured pattern matches nothing, so a checkpoint-only set is NOT exempt', () => {
  assert.equal(sweepCheckpointRxFor(null).test('data/jobs/sweep-checkpoints/x.json'), false);
  assert.equal(
    isSweepCheckpointOnlyPush(['data/jobs/sweep-checkpoints/weekly-sweep-2026-09-05.json']),
    false,
  );
  assert.equal(SWEEP_RX.test('data/jobs/sweep-checkpoints/weekly-sweep-2026-09-05.json'), true);
});

test('isSweepCheckpointOnlyPush: a checkpoint-file-only set is exempt', () => {
  assert.equal(onlyPush(['data/jobs/sweep-checkpoints/weekly-sweep-2026-09-05.json']), true);
});

test('isSweepCheckpointOnlyPush: a render-store-only set is exempt', () => {
  assert.equal(
    onlyPush(['backend/data/data-pipeline/render-store/rec-1/playwright/h/_meta.json'], {
      renderStoreRx: RENDER_STORE_RX,
    }),
    true,
  );
});

test('isSweepCheckpointOnlyPush: checkpoint + render-store together are exempt', () => {
  assert.equal(
    onlyPush(
      [
        'data/jobs/sweep-checkpoints/weekly-sweep-2026-09-05.json',
        'backend/data/data-pipeline/render-store/rec-1/playwright/h/_meta.json',
        'backend/data/data-pipeline/render-store/rec-2/playwright/h2/index.html',
      ],
      { renderStoreRx: RENDER_STORE_RX },
    ),
    true,
  );
});

// plan 4071 T3: with NO renderStoreRx supplied (the config-less-repo default), a render-store
// path is no longer exempt on its own — only the literal checkpoint path is. This is the
// caller-injects contract: the CALLER (main()) resolves coord.config.json and passes the derived
// regex in; a caller that does not is the generic-core posture, not a vetapp regression.
test('isSweepCheckpointOnlyPush: a render-store-only set is NOT exempt with no renderStoreRx supplied', () => {
  assert.equal(
    onlyPush(['backend/data/data-pipeline/render-store/rec-1/playwright/h/_meta.json']),
    false,
  );
});

test('isSweepCheckpointOnlyPush: an EMPTY change set is NOT exempt', () => {
  assert.equal(onlyPush([]), false);
  assert.equal(onlyPush(null), false);
});

test('isSweepCheckpointOnlyPush: ONE real-code file in the push defeats the exemption', () => {
  assert.equal(
    onlyPush([
      'data/jobs/sweep-checkpoints/weekly-sweep-2026-09-05.json',
      'backend/scripts/data-pipeline/weekly-price-sweep.py',
    ]),
    false,
  );
  assert.equal(
    onlyPush([
      'backend/data/data-pipeline/render-store/rec-1/playwright/h/_meta.json',
      'scripts/hooks/pre-push.sh',
    ]),
    false,
  );
});

test('isSweepCheckpointOnlyPush: near-miss paths outside the two allowed trees are NOT exempt', () => {
  for (const path of [
    'data/jobs/sweep-checkpoints/nested/weekly-sweep-2026-09-05.json', // nested
    'data/jobs/sweep-checkpoints/weekly-sweep-2026-09-05.mjs', // not JSON
    'backend/data/render-store/rec-1/playwright/h/_meta.json', // wrong render-store path (no data-pipeline/)
    'a/data/jobs/sweep-checkpoints/weekly-sweep-2026-09-05.json', // not at repo root
    'data/jobs/sweep-checkpoints/weekly-sweep-2026-09-05.json.bak',
  ]) {
    assert.equal(onlyPush([path]), false, `${path} must not be exempt`);
  }
});

test('isSweepCheckpointOnlyPushStdin: a real checkpoint-only push (new branch) is exempt', () => {
  const stdin = `refs/heads/worktree-3682-x ${SHA_A} refs/heads/worktree-3682-x ${Z40}\n`;
  const exempt = onlyPushStdin(stdin, {
    files: () => ['data/jobs/sweep-checkpoints/weekly-sweep-2026-09-05.json'],
    base: () => SHA_C,
    revList: oneRun,
  });
  assert.equal(exempt, true);
});

test('isSweepCheckpointOnlyPushStdin: a cadence push onto an EXISTING worktree branch is exempt', () => {
  // The fast-forward case, which is what every cadence push after the first one actually is.
  const stdin = `refs/heads/worktree-3682-x ${SHA_A} refs/heads/worktree-3682-x ${SHA_B}\n`;
  const exempt = onlyPushStdin(stdin, {
    files: (range) =>
      range === `${SHA_B}..${SHA_A}`
        ? ['backend/data/data-pipeline/render-store/rec-1/playwright/h/_meta.json']
        : ['nope.ts'],
    base: () => 'unused',
    revList: oneRun,
    renderStoreRx: RENDER_STORE_RX,
  });
  assert.equal(exempt, true);
});

test('isSweepCheckpointOnlyPushStdin: stdin with NO qualifying ref line is never exempt', () => {
  // Same subtle case as its drain-status twin: computeRanges' origin/master..HEAD fallback
  // (no ref line on stdin — a manual/test invocation) must never be trusted as the basis for
  // an exemption, even when the diff itself looks perfectly checkpoint-only.
  const checkpointOnly = {
    files: () => ['data/jobs/sweep-checkpoints/weekly-sweep-2026-09-05.json'],
    base: () => SHA_C,
    revList: oneRun,
  };
  assert.equal(onlyPushStdin('', checkpointOnly), false, 'empty stdin');
  assert.equal(
    onlyPushStdin(`refs/claims/3682 ${SHA_A} refs/claims/3682 ${Z40}\n`, checkpointOnly),
    false,
    'coord-only stdin has no qualifying ref',
  );
  assert.equal(
    onlyPushStdin(`(delete) ${Z40} refs/heads/worktree-3682-x ${SHA_B}\n`, checkpointOnly),
    false,
    'a deletion has no qualifying ref',
  );
});

test('isSweepCheckpointOnlyPushStdin: a push mixing a checkpoint file with code is NOT exempt', () => {
  const stdin = `refs/heads/worktree-3682-x ${SHA_A} refs/heads/worktree-3682-x ${SHA_B}\n`;
  const exempt = onlyPushStdin(stdin, {
    files: () => [
      'data/jobs/sweep-checkpoints/weekly-sweep-2026-09-05.json',
      'backend/scripts/data-pipeline/weekly-price-sweep.py',
    ],
    base: () => 'unused',
    revList: oneRun,
  });
  assert.equal(exempt, false);
});

// plan 3682 review round 1 (finding: the exemption was not restricted to worktree
// branches). A `--checkpoint-push` run from `master` (or any non-worktree branch) must
// never take this exemption, even when its diff is perfectly checkpoint-only content —
// the done-worktree land guard that would otherwise catch a stray checkpoint only ever
// watches `worktree-*` branches.
test('isSweepCheckpointOnlyPushStdin: a checkpoint-only-shaped push to master is NOT exempt', () => {
  const stdin = `refs/heads/master ${SHA_A} refs/heads/master ${SHA_B}\n`;
  const exempt = onlyPushStdin(stdin, {
    files: () => ['data/jobs/sweep-checkpoints/weekly-sweep-2026-09-05.json'],
    base: () => 'unused',
    revList: oneRun,
  });
  assert.equal(exempt, false);
});

test('isSweepCheckpointOnlyPushStdin: a checkpoint-only-shaped push to a non-worktree branch is NOT exempt', () => {
  const stdin = `refs/heads/some-other-branch ${SHA_A} refs/heads/some-other-branch ${Z40}\n`;
  const exempt = onlyPushStdin(stdin, {
    files: () => ['backend/data/data-pipeline/render-store/rec-1/playwright/h/_meta.json'],
    base: () => SHA_C,
    revList: oneRun,
  });
  assert.equal(exempt, false);
});

test('isSweepCheckpointOnlyPushStdin: multiple refs where ONE destination is not worktree-* is NOT exempt', () => {
  const stdin =
    `refs/heads/worktree-3682-x ${SHA_A} refs/heads/worktree-3682-x ${SHA_B}\n` +
    `refs/heads/master ${SHA_B} refs/heads/master ${SHA_C}\n`;
  const exempt = onlyPushStdin(stdin, {
    files: () => ['data/jobs/sweep-checkpoints/weekly-sweep-2026-09-05.json'],
    base: () => 'unused',
    revList: oneRun,
  });
  assert.equal(exempt, false);
});

// plan 3682 review round 2 (finding 302d5a): a DELETION ref carries an all-zero
// localSha, so `qualifyingRefs` drops it (it contributes no content diff) — but the
// destination-restriction check was built on `qualifyingRefs` too, so a mixed push
// combining a genuine checkpoint-only worktree ref with a deletion of an unrelated ref
// (e.g. `:refs/heads/master`) saw ONLY the worktree ref, took the exemption, and let the
// deletion through with no gate at all. The destination check must cover every
// non-coord ref line, deletions included.
test('isSweepCheckpointOnlyPushStdin: a mixed push deleting master alongside a checkpoint-only worktree ref is NOT exempt', () => {
  const stdin =
    `refs/heads/worktree-3682-x ${SHA_A} refs/heads/worktree-3682-x ${SHA_B}\n` +
    `(delete) ${Z40} refs/heads/master ${SHA_C}\n`;
  const exempt = onlyPushStdin(stdin, {
    files: () => ['data/jobs/sweep-checkpoints/weekly-sweep-2026-09-05.json'],
    base: () => 'unused',
    revList: oneRun,
  });
  assert.equal(exempt, false);
});

// plan 3682 review round 3 (finding 11): round 2 closed the deletion hole only for
// destinations that are not worktree branches. Deleting an UNRELATED `worktree-*` branch
// still satisfied `isWorktreeBranchRef`, so a push combining a real checkpoint cadence ref
// with `:refs/heads/worktree-9999-someone-elses-slug` took the exemption and removed
// another session's branch with the whole battery skipped. A deletion contributes no
// content, so no content check can ever vouch for it: this exemption refuses any push
// carrying one, whatever the destination looks like.
test('isSweepCheckpointOnlyPushStdin: deleting an unrelated worktree branch alongside a checkpoint ref is NOT exempt', () => {
  const stdin =
    `refs/heads/worktree-3682-x ${SHA_A} refs/heads/worktree-3682-x ${SHA_B}\n` +
    `(delete) ${Z40} refs/heads/worktree-9999-other ${SHA_C}\n`;
  const exempt = onlyPushStdin(stdin, {
    files: () => ['data/jobs/sweep-checkpoints/weekly-sweep-2026-09-05.json'],
    base: () => 'unused',
    revList: oneRun,
  });
  assert.equal(exempt, false);
});

// plan 3682 review round 2 (finding 25a360): the round-1 `WORKTREE_BRANCH_REF_RX` matched
// the EMPTY slug (`refs/heads/worktree-`, no trailing text), while the canonical
// `slugFromBranch` (scripts/coord/redgreen-lib.mjs) — which the downstream `done-worktree.mjs`
// worktree-land guard is built on — rejects it. A checkpoint-only push to that empty-slug
// destination must not be exempt either, so the two layers agree on what "a worktree
// branch" means.
test('isSweepCheckpointOnlyPushStdin: a checkpoint-only-shaped push to the EMPTY-slug worktree ref is NOT exempt', () => {
  const stdin = `refs/heads/worktree- ${SHA_A} refs/heads/worktree- ${Z40}\n`;
  const exempt = onlyPushStdin(stdin, {
    files: () => ['data/jobs/sweep-checkpoints/weekly-sweep-2026-09-05.json'],
    base: () => SHA_C,
    revList: oneRun,
  });
  assert.equal(exempt, false);
});

// ── Push preflight (2026-10-17 non-fast-forward incident) ───────────────────
//
// git leaves OUT of the pre-push stdin every ref it has already rejected locally (a
// non-fast-forward against a remote tip whose objects it has) or found up to date, and still runs
// the hook. The hook used to read that empty stdin as a manual run and scope every gate to a
// two-dot origin/master..HEAD diff — the remote-only files — for a push git was about to reject.

const unasked = (name) => () => {
  throw new Error(`${name} must not be asked here`);
};

test('pushPreflight: empty stdin from a MANUAL run (no git args) proceeds and asks git nothing', () => {
  const v = pushPreflight('', { invokedByGit: false, hasCommit: unasked('hasCommit') });
  assert.equal(v.code, PREFLIGHT_PROCEED);
});

test('pushPreflight: git-invoked with NO ref line is ALWAYS nothing-to-push, never a block, and asks git nothing', () => {
  // git does not say which ref the user named, so a rejected master push and an up-to-date push of
  // another ref look the same here; either way git will send nothing and prints its own verdict.
  const v = pushPreflight('', { invokedByGit: true, hasCommit: unasked('hasCommit') });
  assert.equal(v.code, PREFLIGHT_NOTHING_TO_PUSH);
  assert.match(v.message, /git is sending no refs/);
  assert.match(v.message, /node scripts\/heal-main\.mjs/);
  assert.equal(v.message.includes('\n'), false, 'the reason is one line');
});

test('pushPreflight: a master line whose remote tip this clone never fetched blocks (fetch first)', () => {
  const v = pushPreflight(`refs/heads/master ${SHA_A} refs/heads/master ${SHA_B}\n`, {
    invokedByGit: true,
    hasCommit: (sha) => {
      assert.equal(sha, SHA_B);
      return false;
    },
  });
  assert.equal(v.code, PREFLIGHT_NON_FF);
  assert.match(v.message, /fetch first/);
});

test('pushPreflight: a master line whose remote tip is known proceeds (git listed it: a fast-forward, or deliberately forced)', () => {
  const v = pushPreflight(`refs/heads/master ${SHA_A} refs/heads/master ${SHA_B}\n`, {
    invokedByGit: true,
    hasCommit: () => true,
  });
  assert.equal(v.code, PREFLIGHT_PROCEED);
});

test('pushPreflight: a FORCE-pushed worktree branch is never judged, even over a remote tip never fetched', () => {
  const v = pushPreflight(`refs/heads/worktree-x ${SHA_A} refs/heads/worktree-x ${SHA_B}\n`, {
    invokedByGit: true,
    hasCommit: unasked('hasCommit'),
  });
  assert.equal(v.code, PREFLIGHT_PROCEED);
});

test('pushPreflight: a new master (all-zero remote sha) and a coord ref proceed', () => {
  const opts = { invokedByGit: true, hasCommit: unasked('hasCommit') };
  assert.equal(
    pushPreflight(`refs/heads/master ${SHA_A} refs/heads/master ${Z40}\n`, opts).code,
    PREFLIGHT_PROCEED,
  );
  assert.equal(
    pushPreflight(`refs/heads/coord/claims/1 ${SHA_A} refs/heads/coord/claims/1 ${SHA_B}\n`, opts)
      .code,
    PREFLIGHT_PROCEED,
  );
});

// ── Real-git fixture: what git actually hands the hook ──────────────────────
//
// The incident's shape: one shared .git (a main checkout plus a sibling worktree, like the vetapp
// main checkout every session pushes through), the sibling advances the remote with a frontend
// change, and the main checkout's master carries only a docs commit on the old base. A capture
// hook records exactly what git feeds pre-push. Every git child runs with the GIT_*-scrubbed env
// (this file runs inside the pre-push hook, whose GIT_DIR would otherwise point the fixture at the
// real repository) and an explicit hooks dir, so no ambient hook or repo state reaches it.
const mkdtempSync = trackedMkdtempSync();
const CLI = join(dirname(fileURLToPath(import.meta.url)), 'compute-push-diff.mjs');

function fixtureEnv() {
  const env = cleanGitEnv();
  delete env.PRE_PUSH_DIFF_GIT_BIN;
  return env;
}

function makeRaceFixture() {
  const root = mkdtempSync(join(tmpdir(), 'cpd-nonff-'));
  const noHooks = join(root, 'no-hooks');
  const capHooks = join(root, 'cap-hooks');
  mkdirSync(noHooks);
  mkdirSync(capHooks);
  const capture = join(root, 'stdin.txt').replace(/\\/g, '/');
  writeFileSync(
    join(capHooks, 'pre-push'),
    `#!/bin/sh\ncat > "${capture}"\necho "$#" > "${capture}.argc"\nexit 1\n`,
  );
  chmodSync(join(capHooks, 'pre-push'), 0o755);
  const cfg = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false'];
  const git = (cwd, args, { hooks = noHooks } = {}) =>
    spawnSync(
      'git',
      ['-c', `core.hooksPath=${hooks}`, '-c', 'core.autocrlf=false', ...cfg, ...args],
      {
        cwd,
        env: fixtureEnv(),
        encoding: 'utf8',
      },
    );
  const ok = (cwd, args) => {
    const r = git(cwd, args);
    assert.equal(r.status, 0, `git ${args.join(' ')} failed:\n${r.stdout}\n${r.stderr}`);
    return r.stdout.trim();
  };
  const write = (dir, rel, text) => {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  };
  const remote = join(root, 'remote.git');
  const main = join(root, 'main');
  const sib = join(root, 'sib');
  const other = join(root, 'other-clone');
  ok(root, ['init', '-q', '--bare', '-b', 'master', remote]);
  ok(root, ['init', '-q', '-b', 'master', main]);
  ok(main, ['remote', 'add', 'origin', remote]);
  write(main, 'docs/a.md', 'a\n');
  write(main, 'frontend/src/f.ts', 'export const f = 1;\n');
  ok(main, ['add', '-A']);
  ok(main, ['commit', '-q', '-m', 'base']);
  ok(main, ['push', '-q', 'origin', 'master']);
  const base = ok(main, ['rev-parse', 'HEAD']);
  // A SEPARATE clone (its own .git) cut before the remote moves never gets the sibling's objects:
  // git's "fetch first" shape.
  ok(root, ['clone', '-q', remote, other]);
  // The sibling worktree shares main's .git, so its push moves main's origin/master and leaves its
  // objects in main's store — git can then classify main's push as non-fast-forward by itself.
  ok(main, ['worktree', 'add', '-q', '-b', 'sib', sib, 'origin/master']);
  write(sib, 'frontend/src/f.ts', 'export const f = 2;\n');
  ok(sib, ['commit', '-q', '-am', 'sibling frontend change']);
  ok(sib, ['push', '-q', 'origin', 'sib:master']);
  ok(sib, ['push', '-q', 'origin', 'sib:refs/heads/worktree-x']);
  write(main, 'docs/a.md', 'a2\n');
  ok(main, ['commit', '-q', '-am', 'docs only']);
  write(other, 'docs/a.md', 'a3\n');
  ok(other, ['commit', '-q', '-am', 'docs only (other clone)']);
  const capturedPush = (cwd, args) => {
    for (const f of [capture, `${capture}.argc`]) {
      if (existsSync(f)) writeFileSync(f, '');
    }
    const r = git(cwd, ['push', ...args], { hooks: capHooks });
    assert.ok(existsSync(capture), `the capture hook did not run:\n${r.stdout}\n${r.stderr}`);
    return {
      status: r.status,
      stdin: readFileSync(capture, 'utf8'),
      argc: readFileSync(`${capture}.argc`, 'utf8').trim(),
    };
  };
  const cli = (cwd, args, input) =>
    spawnSync(process.execPath, [CLI, ...args], {
      cwd,
      input,
      env: fixtureEnv(),
      encoding: 'utf8',
    });
  return { main, other, base, ok, capturedPush, cli };
}

// Built ONCE and shared: no case below changes its state (the capture hook exits 1, so every
// push is refused before anything is sent), and node:test runs a file's top-level tests in order,
// so the shared capture file is never written by two cases at once.
let raceFixtureMemo = null;
function raceFixture() {
  raceFixtureMemo ??= makeRaceFixture();
  return raceFixtureMemo;
}

const PREFLIGHT_ARGS = ['--preflight', '--invoked-by-git'];

test('real git: a docs-only master push behind a moved remote gets EMPTY stdin, and the preflight skips every gate (git rejects it itself)', () => {
  const fx = raceFixture();
  // The fixture reproduces the bug's input: a two-dot diff sweeps in the sibling's file.
  const twoDot = fx.ok(fx.main, ['diff', '--name-only', 'origin/master..HEAD']);
  assert.deepEqual(twoDot.split('\n').sort(), ['docs/a.md', 'frontend/src/f.ts']);
  const push = fx.capturedPush(fx.main, ['origin', 'master']);
  assert.notEqual(push.status, 0, 'git must reject this push');
  assert.equal(
    push.stdin.trim(),
    '',
    `a locally-rejected ref must not reach the hook, got:\n${push.stdin}`,
  );
  assert.equal(push.argc, '2', 'git passes <remote> <url> to pre-push');
  const pf = fx.cli(fx.main, PREFLIGHT_ARGS, push.stdin);
  assert.equal(pf.status, PREFLIGHT_NOTHING_TO_PUSH, `${pf.stdout}\n${pf.stderr}`);
  assert.match(pf.stdout, /git is sending no refs/);
});

test("real git: with empty stdin the fallback scope is the push's own docs file, never the remote-only frontend file", () => {
  const fx = raceFixture();
  const ranges = fx.cli(fx.main, ['--ranges'], '');
  assert.equal(ranges.status, 0, ranges.stderr);
  assert.equal(ranges.stdout.trim(), `${fx.base}..HEAD`);
  const files = fx.cli(fx.main, [], '');
  assert.equal(files.status, 0, files.stderr);
  assert.deepEqual(files.stdout.trim().split('\n'), ['docs/a.md']);
});

test('real git: a master push over a remote tip this clone never fetched is listed, and the preflight blocks it (fetch first)', () => {
  const fx = raceFixture();
  const push = fx.capturedPush(fx.other, ['origin', 'master']);
  assert.match(push.stdin, /^refs\/heads\/master [0-9a-f]{40} refs\/heads\/master [0-9a-f]{40}/);
  const pf = fx.cli(fx.other, PREFLIGHT_ARGS, push.stdin);
  assert.equal(pf.status, PREFLIGHT_NON_FF, `${pf.stdout}\n${pf.stderr}`);
  assert.match(pf.stdout, /fetch first/);
});

test('real git: a FORCE push of a worktree branch is listed, passes the preflight, and re-tests only its own rewritten commits', () => {
  const fx = raceFixture();
  const push = fx.capturedPush(fx.main, ['--force', 'origin', 'master:refs/heads/worktree-x']);
  assert.match(push.stdin, /refs\/heads\/worktree-x [0-9a-f]{40}\s*$/m);
  const pf = fx.cli(fx.main, PREFLIGHT_ARGS, push.stdin);
  assert.equal(pf.status, PREFLIGHT_PROCEED, `${pf.stdout}\n${pf.stderr}`);
  const files = fx.cli(fx.main, [], push.stdin);
  assert.equal(files.status, 0, files.stderr);
  assert.deepEqual(files.stdout.trim().split('\n'), ['docs/a.md']);
});

test('real git (plan 5282): a push after merging master tests only the branch-own commit, never master files', () => {
  const root = mkdtempSync(join(tmpdir(), 'cpd-merge-'));
  const cfg = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false'];
  const ok = (cwd, args) => {
    const r = spawnSync('git', [...cfg, ...args], { cwd, env: fixtureEnv(), encoding: 'utf8' });
    assert.equal(r.status, 0, `git ${args.join(' ')} failed:\n${r.stdout}\n${r.stderr}`);
    return r.stdout.trim();
  };
  const write = (rel, text) => {
    mkdirSync(dirname(join(root, 'w', rel)), { recursive: true });
    writeFileSync(join(root, 'w', rel), text);
  };
  const w = join(root, 'w');
  ok(root, ['init', '-q', '--bare', '-b', 'master', join(root, 'r.git')]);
  ok(root, ['init', '-q', '-b', 'master', w]);
  ok(w, ['remote', 'add', 'origin', join(root, 'r.git')]);
  write('base.md', 'b\n');
  ok(w, ['add', '-A']);
  ok(w, ['commit', '-q', '-m', 'base']);
  ok(w, ['push', '-q', 'origin', 'master']);
  ok(w, ['checkout', '-q', '-b', 'worktree-x']);
  write('branch-one.mjs', '1\n');
  ok(w, ['add', '-A']);
  ok(w, ['commit', '-q', '-m', 'branch one']);
  const pushedTip = ok(w, ['rev-parse', 'HEAD']);
  ok(w, ['checkout', '-q', 'master']);
  write('master-only.ts', 'm\n');
  ok(w, ['add', '-A']);
  ok(w, ['commit', '-q', '-m', 'master moves']);
  ok(w, ['push', '-q', 'origin', 'master']);
  ok(w, ['fetch', '-q', 'origin']);
  ok(w, ['checkout', '-q', 'worktree-x']);
  ok(w, ['merge', '-q', '--no-edit', 'origin/master']);
  const merge = ok(w, ['rev-parse', 'HEAD']);
  write('branch-two.mjs', '2\n');
  ok(w, ['add', '-A']);
  ok(w, ['commit', '-q', '-m', 'branch two']);
  const tip = ok(w, ['rev-parse', 'HEAD']);
  const stdin = `refs/heads/worktree-x ${tip} refs/heads/worktree-x ${pushedTip}\n`;
  const run = (args) =>
    spawnSync(process.execPath, [CLI, ...args], {
      cwd: w,
      input: stdin,
      env: fixtureEnv(),
      encoding: 'utf8',
    });
  const ranges = run(['--ranges']);
  assert.equal(ranges.status, 0, ranges.stderr);
  assert.equal(ranges.stdout.trim(), `${merge}..${tip}`);
  const files = run([]);
  assert.equal(files.status, 0, files.stderr);
  assert.deepEqual(files.stdout.trim().split('\n'), ['branch-two.mjs']);
  // A first push of the same branch ranges from the merge-base once: both branch files, still no
  // master file (the merge contributes nothing).
  const first = spawnSync(process.execPath, [CLI], {
    cwd: w,
    input: `refs/heads/worktree-x ${tip} refs/heads/worktree-x ${Z40}\n`,
    env: fixtureEnv(),
    encoding: 'utf8',
  });
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(first.stdout.trim().split('\n'), ['branch-one.mjs', 'branch-two.mjs']);
});
