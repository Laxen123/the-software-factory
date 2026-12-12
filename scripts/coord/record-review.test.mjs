import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
// record-review's verdict path on the review record store (plan 5742 B1), its refusals, its
// and its nudges.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { wikiDecisionNudge } from './record-review.mjs';
import { findingKey } from './review-markers.mjs';
// plan 4096 T2: the wiki-subject predicate is core now (its patterns are coord.config.json data).
import { wikiCheckpointNeeded } from './wiki-checkpoint.mjs';
import { reviewKeyPatchId, buildReviewRecord, writeReviewRecord } from './review-record-store.mjs';
import { makeReviewStoreRepo, runRRCapture } from '../test-helpers/record-review-test-helpers.mjs';

for (const k of [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
])
  delete process.env[k];

const SLUG = '5742-Coord-record-review-fixture';
const PLAN = '5742';
const ENV = { COORD_SESSION_ID: 'test-session-5742' };

// ── the verdict path: refusals (nothing is written) ─────────────────────────────────────────

test('record-review <VERDICT>: --review-method is required, gpt-review and unknown methods are refused, nothing written', () => {
  const r = makeReviewStoreRepo(SLUG);
  try {
    const cases = [
      [['PASS'], /--review-method is required: one of self-read \| substitute \| code-review/],
      [['PASS', '--review-method'], /--review-method is required/],
      [
        ['PASS', '--review-method', 'gpt-review'],
        /the gpt-review runner records its own verdict; nothing to record by hand/,
      ],
      [
        ['PASS', '--review-method', 'claude-review'],
        /claude-review workflow.*review-diff-scope.mjs finish/,
      ],
      // plan 6059: the legacy name is still a known method (read as claude-review), never "not a review method".
      [
        ['PASS', '--review-method', 'sonnet-review'],
        /claude-review workflow.*review-diff-scope.mjs finish/,
      ],
      [['PASS', '--review-method', 'eyeballed'], /"eyeballed" is not a review method/],
      [['PASS', '--review-method', 'self-read', '--no-push'], /remote by design.*--dry/],
      [['PASS', '--review-method', 'self-read', '--carry-dispositions'], /retired by plan 4538/],
      [['MAYBE', '--review-method', 'self-read'], /first arg must be PASS \| NITS \| BUGS-FOUND/],
    ];
    for (const [args, rx] of cases) {
      const res = runRRCapture(r.wtDir, args, ENV);
      assert.equal(res.status, 2, `${args.join(' ')} → ${res.stderr}`);
      assert.match(res.stderr, rx, args.join(' '));
    }
    assert.equal(r.reviewsTip(), '', 'no refusal created the reviews ref');
  } finally {
    r.cleanup();
  }
});

test('record-review: a slug with no plan id, and --slug naming another worktree, refuse (exit 2) and write nothing', () => {
  const r = makeReviewStoreRepo('no-plan-id-fixture');
  try {
    const noId = runRRCapture(r.wtDir, ['PASS', '--review-method', 'self-read'], ENV);
    assert.equal(noId.status, 2, noId.stderr);
    assert.match(noId.stderr, /names no plan id/);
    // plan 1105: --slug from the MAIN checkout must not record (MAIN's HEAD is not the tip).
    const fromMain = runRRCapture(
      r.mainDir,
      ['PASS', '--review-method', 'self-read', '--slug', 'no-plan-id-fixture'],
      ENV,
    );
    assert.equal(fromMain.status, 2, fromMain.stderr);
    assert.match(fromMain.stderr, /worktree-no-plan-id-fixture/);
    assert.equal(r.reviewsTip(), '');
  } finally {
    r.cleanup();
  }
});

test('record-review repin is refused for the review family: the record key needs no repin', () => {
  const r = makeReviewStoreRepo(SLUG);
  try {
    const res = runRRCapture(r.wtDir, ['repin'], ENV);
    assert.equal(res.status, 2, res.stderr);
    assert.match(
      res.stderr,
      /record-review repin: review records are keyed by the reviewable patch-id; no repin is needed/,
    );
    assert.equal(r.reviewsTip(), '');
  } finally {
    r.cleanup();
  }
});

// ── the verdict path: what is stored ──────────────────────────────────────────────────────────

test('record-review PASS --review-method self-read writes a self-attested record keyed by the reviewable patch-id', () => {
  const r = makeReviewStoreRepo(SLUG);
  try {
    const res = runRRCapture(r.wtDir, ['PASS', '--review-method', 'self-read'], ENV);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /recorded PASS for plan 5742 \(self-attested self-read, 0 finding/);
    const tip = r.g(r.wtDir, 'rev-parse', 'HEAD').trim();
    const rec = r.stored(PLAN);
    assert.ok(rec, 'the record is on origin');
    assert.equal(rec.verdict, 'PASS');
    assert.equal(rec.family, 'review');
    assert.equal(rec.tip, tip);
    assert.equal(rec.base, r.g(r.wtDir, 'merge-base', 'origin/master', tip).trim());
    assert.equal(rec.patchId, reviewKeyPatchId(r.wtDir, tip, { base: 'origin/master' }));
    assert.match(rec.patchId, /^[0-9a-f]{40}$/, 'a reviewable change gives a real key');
    assert.deepEqual(rec.method, { lane: 'self-read' });
    assert.equal(rec.round, 1);
    assert.equal(rec.writer.kind, 'self-attested');
    assert.equal(rec.writer.sessionId, 'test-session-5742');
    assert.deepEqual(rec.findings, []);
    // No session entry exists in this fixture (and no coord.config.json, so the single-file
    // layout, which used to no-op the marker write): none was needed or written.
    assert.equal(existsSync(join(r.mainDir, 'docs/handoff/sessions')), false);
  } finally {
    r.cleanup();
  }
});

test('record-review: a branch touching no reviewable path records the literal "empty" key', () => {
  const r = makeReviewStoreRepo(SLUG, { worktreeFiles: { 'docs/notes.md': '# notes\n' } });
  try {
    const res = runRRCapture(r.wtDir, ['PASS', '--review-method', 'substitute'], ENV);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(r.stored(PLAN).patchId, 'empty');
  } finally {
    r.cleanup();
  }
});

test('record-review --dry prints the record JSON and writes nothing', () => {
  const r = makeReviewStoreRepo(SLUG);
  try {
    const res = runRRCapture(r.wtDir, ['PASS', '--review-method', 'code-review', '--dry'], ENV);
    assert.equal(res.status, 0, res.stderr);
    const printed = JSON.parse(res.stdout);
    assert.equal(printed.verdict, 'PASS');
    assert.equal(printed.writer.kind, 'self-attested');
    assert.deepEqual(printed.method, { lane: 'code-review' });
    assert.equal(r.reviewsTip(), '', '--dry wrote nothing');
  } finally {
    r.cleanup();
  }
});

test('record-review keeps the existing record round and warns when it replaces a runner record for the same content', () => {
  const r = makeReviewStoreRepo(SLUG);
  try {
    const tip = r.g(r.wtDir, 'rev-parse', 'HEAD').trim();
    const patchId = reviewKeyPatchId(r.wtDir, tip, { base: 'origin/master' });
    writeReviewRecord(
      r.mainDir,
      buildReviewRecord({
        planId: PLAN,
        patchId,
        tip,
        findings: [],
        method: { lane: 'gpt-review' },
        round: 3,
        writer: { kind: 'runner', sessionId: 'runner-1' },
      }),
    );
    const res = runRRCapture(r.wtDir, ['PASS', '--review-method', 'code-review'], ENV);
    assert.equal(res.status, 0, res.stderr);
    assert.match(
      res.stderr,
      /replacing a runner-written PASS record for this same reviewed content/,
    );
    const rec = r.stored(PLAN);
    assert.equal(rec.round, 3, 'the round is the existing record round');
    assert.equal(rec.writer.kind, 'self-attested');
    assert.equal(rec.method.lane, 'code-review');
  } finally {
    r.cleanup();
  }
});

test('record-review counts: --review-stats fills a fan-out method receipt, explicit flags win, never the method', () => {
  const r = makeReviewStoreRepo(SLUG);
  try {
    const tip = r.g(r.wtDir, 'rev-parse', 'HEAD').trim();
    const stats = join(r.root, 'stats.json');
    writeFileSync(
      stats,
      JSON.stringify({
        identity: { endSha: tip },
        findings: [],
        stats: { finders: 6, verifierAgents: 4, escalated: 1 },
      }),
    );
    // A stats file never supplies the method.
    const noMethod = runRRCapture(r.wtDir, ['PASS', '--review-stats', stats], ENV);
    assert.equal(noMethod.status, 2);
    assert.match(noMethod.stderr, /--review-method is required/);
    const res = runRRCapture(
      r.wtDir,
      ['PASS', '--review-method', 'code-review', '--review-stats', stats, '--finders', '9'],
      ENV,
    );
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(r.stored(PLAN).method, {
      lane: 'code-review',
      counts: { finders: 9, verifiers: 4, adjudicated: 1 },
    });
    // Counts mean nothing for a non-fan-out method: dropped, with a warning.
    const self = runRRCapture(
      r.wtDir,
      ['PASS', '--review-method', 'self-read', '--finders', '3'],
      ENV,
    );
    assert.equal(self.status, 0, self.stderr);
    assert.match(self.stderr, /takes no counts/);
    assert.deepEqual(r.stored(PLAN).method, { lane: 'self-read' });
    // A stats file whose identity names another tip is refused.
    writeFileSync(stats, JSON.stringify({ identity: { endSha: 'a'.repeat(40) }, stats: {} }));
    const stale = runRRCapture(
      r.wtDir,
      ['PASS', '--review-method', 'code-review', '--review-stats', stats],
      ENV,
    );
    assert.equal(stale.status, 2);
    assert.match(stale.stderr, /does not match recorded sha/);
  } finally {
    r.cleanup();
  }
});

// ── the nudges still print after a record ─────────────────────────────────────────────────────

test('record-review PASS prints the wiki-decision nudge when the diff is wiki-owned, and stays quiet otherwise (same exit code)', () => {
  const config = JSON.stringify({
    handoffLayout: 'sessions',
    handoffDir: 'docs/handoff',
    seedShardDir: 'backend/src/data/seed',
  });
  const wiki = makeReviewStoreRepo(SLUG, {
    mainFiles: { 'coord.config.json': config },
    worktreeFiles: {
      'backend/src/data/seed/chains.json': '{}\n',
      'scripts/feature.mjs': 'export const x = 1;\n',
    },
  });
  const plain = makeReviewStoreRepo(SLUG, { mainFiles: { 'coord.config.json': config } });
  try {
    const wikiRes = runRRCapture(wiki.wtDir, ['PASS', '--review-method', 'self-read'], ENV);
    const plainRes = runRRCapture(plain.wtDir, ['PASS', '--review-method', 'self-read'], ENV);
    assert.equal(wikiRes.status, 0, wikiRes.stderr);
    assert.equal(plainRes.status, 0, plainRes.stderr);
    assert.match(wikiRes.stdout, /record-wiki\.mjs WROTE/);
    assert.doesNotMatch(plainRes.stdout, /record-wiki\.mjs/);
    // --dry stays silent on the nudge.
    const dry = runRRCapture(wiki.wtDir, ['PASS', '--review-method', 'self-read', '--dry'], ENV);
    assert.doesNotMatch(dry.stdout, /record-wiki\.mjs/);
  } finally {
    wiki.cleanup();
    plain.cleanup();
  }
});

test('record-review PASS prints the live-check nudge for a diff a feature recipe watches', () => {
  const recipe =
    '---\nid: example.page\ntitle: Example\nfeatures: ["1. Landing experience"]\nroutes: ["/"]\nwatches: ["frontend/src/x.tsx"]\ntier: feature\n---\n\n# Example\n\nOpen `/`. Expect: something.\n\n```steps\n- goto: /\n- shot: landing\n```\n';
  for (const selected of [false, true]) {
    const r = makeReviewStoreRepo(SLUG, {
      mainFiles: {
        'coord.config.json': '{"handoffLayout":"sessions","handoffDir":"docs/handoff"}\n',
      },
      worktreeFiles: {
        'docs/feature-recipes/example.md': recipe,
        [selected ? 'frontend/src/x.tsx' : 'other.txt']: 'content\n',
      },
    });
    try {
      const res = runRRCapture(r.wtDir, ['PASS', '--review-method', 'self-read'], ENV);
      assert.equal(res.status, 0, res.stderr);
      if (selected) {
        assert.match(res.stderr, /LIVE CHECK NOT DONE FOR THIS LAND/);
        assert.match(res.stderr, /^live-check: no current record for example.page/m);
      } else assert.doesNotMatch(res.stderr, /^live-check:/m);
    } finally {
      r.cleanup();
    }
  }
});

// ── plan 3764: wikiDecisionNudge — the review-record-time nudge for the WIKI_CHECKPOINT halt ──

// plan 3958: the coord-kit ships no wikiSubjectPatterns, so these tests inject a portable, fixed
// pattern via wikiCheckpointNeeded's own injectable 4th parameter, threaded through
// wikiDecisionNudge's `needed` override.
const WIKI_TEST_PATTERNS = [/^backend\/scripts\/data-pipeline\//];
const neededForTest = (changedFiles, chainsChanged) =>
  wikiCheckpointNeeded(changedFiles, chainsChanged, false, WIKI_TEST_PATTERNS);
// The seed shard root a chains.json path is built from (a display string, never an open).
const SEED_SHARD_DIR = 'backend/src/data/seed';

test('wikiDecisionNudge: fires the full advisory block when a wiki-owned subject changed and no marker is recorded', () => {
  // Sanity: pin the fixture path against the injected portable predicate, so this test rots
  // loudly if WIKI_TEST_PATTERNS ever stops matching it, instead of silently testing nothing.
  assert.equal(neededForTest(['backend/scripts/data-pipeline/x.py']), true);

  const headSha = 'a'.repeat(40);
  const text = wikiDecisionNudge({
    changedFiles: ['backend/scripts/data-pipeline/x.py'],
    chainsChanged: false,
    marker: null,
    headSha,
    headPatchId: null,
    chainsPath: null, // chainsChanged is false — never read; explicit per chainsPath's no-default contract
    needed: neededForTest,
  });
  assert.match(text, /record-wiki\.mjs WROTE/);
  assert.match(text, /record-wiki\.mjs SKIP/);
  assert.match(text, /WIKI_CHECKPOINT/);
  assert.match(text, /exit 26/);
  assert.match(text, /backend\/scripts\/data-pipeline\/x\.py/);
});

test('wikiDecisionNudge: a marker recorded for the SAME sha prints the one-line recorded state, no warning block', () => {
  const headSha = 'b'.repeat(40);
  const text = wikiDecisionNudge({
    changedFiles: ['backend/scripts/data-pipeline/x.py'],
    chainsChanged: false,
    marker: { decision: 'WROTE', sha: headSha, patchId: null },
    headSha,
    headPatchId: null,
    chainsPath: null,
    needed: neededForTest,
  });
  assert.equal(text, `wiki decision: WROTE @ ${headSha.slice(0, 7)} (recorded)`);
  assert.doesNotMatch(text, /⚠/);
});

test('wikiDecisionNudge: a STALE-sha marker still counts as recorded when its range patch-id matches HEAD (plan 2743 identity)', () => {
  const headSha = 'c'.repeat(40);
  const text = wikiDecisionNudge({
    changedFiles: ['backend/scripts/data-pipeline/x.py'],
    chainsChanged: false,
    marker: { decision: 'SKIP', sha: 'd'.repeat(40), patchId: 'deadbeef' },
    headSha,
    headPatchId: () => 'deadbeef', // the memoized thunk shape every real caller passes
    chainsPath: null,
    needed: neededForTest,
  });
  assert.equal(text, `wiki decision: SKIP @ ${'d'.repeat(7)} (recorded)`);
});

test('wikiDecisionNudge: returns null when the diff touches no wiki-owned subject', () => {
  const text = wikiDecisionNudge({
    changedFiles: ['frontend/src/x.ts'],
    chainsChanged: false,
    marker: null,
    headSha: 'e'.repeat(40),
    headPatchId: null,
    chainsPath: null,
  });
  assert.equal(text, null);
});

test('wikiDecisionNudge: chainsChanged alone (the path-presence proxy) fires the checkpoint off an otherwise non-wiki diff', () => {
  // chainsPath built from the local SEED_SHARD_DIR const (declared above, plan 3961 T2.7b
  // follow-up) — chainsPath has no default any more, and this is the one case where
  // chainsChanged is true, so the real caller-built path is actually read.
  const chainsPath = `${SEED_SHARD_DIR}/chains.json`;
  const text = wikiDecisionNudge({
    changedFiles: [chainsPath],
    chainsChanged: true,
    marker: null,
    headSha: 'f'.repeat(40),
    headPatchId: null,
    chainsPath,
  });
  assert.match(text, /backend\/src\/data\/seed\/chains\.json/);
});

// plan 4096, gpt-review round 4 (four angles): the advisory path asks the wiki predicate TWICE —
// once at printWikiDecisionNudge's own gate, and again HERE, inside wikiMatchedNudgePaths' per-file
// walk. Since plan 4096 that predicate reads coord.config.json on first use and lets a malformed
// one throw (deliberately: the land's WIKI_CHECKPOINT seam must never fail open), so a guard
// wrapped around only the FIRST call leaves this one uncovered. That is precisely the shape round
// 3 shipped and round 4 caught, which is why the guard now sits at printWikiDecisionNudge's own
// boundary. This pins the fact that makes the boundary necessary.
test('wikiDecisionNudge asks `needed` more than once, so an advisory guard must wrap the WHOLE path (plan 4096 round 4)', () => {
  let calls = 0;
  const needed = () => {
    calls += 1;
    return true;
  };
  wikiDecisionNudge({
    changedFiles: ['backend/src/adapters/a.ts'],
    chainsChanged: false,
    marker: null,
    headSha: 'abc1234',
    chainsPath: null,
    needed,
  });
  assert.ok(calls > 1, `expected more than one predicate call, got ${calls}`);

  // …and a predicate that throws on that SECOND call really does escape this function — the
  // exact leak a first-call-only try/catch could not hold.
  let n = 0;
  const throwsLate = () => {
    n += 1;
    if (n > 1) throw new Error('config read failed on the per-file walk');
    return true;
  };
  assert.throws(
    () =>
      wikiDecisionNudge({
        changedFiles: ['backend/src/adapters/a.ts'],
        chainsChanged: false,
        marker: null,
        headSha: 'abc1234',
        chainsPath: null,
        needed: throwsLate,
      }),
    /per-file walk/,
  );
});

test('wikiDecisionNudge: follows the injected `needed` predicate (defaulting to wikiCheckpointNeeded) — proves it carries no copied pattern list', () => {
  const fired = wikiDecisionNudge({
    changedFiles: ['frontend/src/x.ts'], // NOT a real wiki-owned path
    chainsChanged: false,
    marker: null,
    headSha: 'a1'.repeat(20),
    headPatchId: null,
    needed: () => true,
    chainsPath: null,
  });
  assert.ok(fired, 'an injected needed:true predicate fires the nudge even off a non-wiki path');

  const silent = wikiDecisionNudge({
    changedFiles: ['backend/scripts/data-pipeline/x.py'], // a REAL wiki-owned path
    chainsChanged: false,
    marker: null,
    headSha: 'b2'.repeat(20),
    headPatchId: null,
    needed: () => false,
    chainsPath: null,
  });
  assert.equal(
    silent,
    null,
    'an injected needed:false predicate stays silent even off a real wiki-owned path',
  );
});

// One repository fixture for all three methods (plan 5816, review row 1aa988c): the runner
// record is re-seeded before each method, so every method still writes over a runner record
// carrying one open and one dispositioned finding, with the same four assertions per method.
test('same-key self-read, substitute and code-review writes retain open findings and explicit dispositions', () => {
  const r = makeReviewStoreRepo(SLUG);
  try {
    const tip = r.g(r.wtDir, 'rev-parse', 'HEAD').trim();
    const patchId = reviewKeyPatchId(r.wtDir, tip);
    const findings = [
      { file: 'scripts/a.mjs', line: 1, summary: 'open bug', verdict: 'CONFIRMED' },
      {
        file: 'scripts/b.mjs',
        line: 2,
        summary: 'fixed bug',
        verdict: 'CONFIRMED',
        disposition: { type: 'fixed' },
      },
    ];
    for (const method of ['self-read', 'substitute', 'code-review']) {
      writeReviewRecord(
        r.mainDir,
        buildReviewRecord({
          planId: PLAN,
          patchId,
          tip,
          findings,
          method: { lane: 'gpt-review' },
          writer: { kind: 'runner' },
        }),
      );
      const res = runRRCapture(r.wtDir, ['PASS', '--review-method', method], ENV);
      assert.equal(res.status, 0, `${method}: ${res.stderr}`);
      const stored = r.stored(PLAN);
      assert.equal(stored.verdict, 'BUGS-FOUND', method);
      assert.equal(stored.findings.length, 2, method);
      assert.equal(stored.findings[0].disposition, null, method);
      assert.equal(stored.findings[1].disposition.type, 'fixed', method);
    }
  } finally {
    r.cleanup();
  }
});

test('copy-review stats carry their reviewed coverage into the record', () => {
  const r = makeReviewStoreRepo(SLUG);
  try {
    const stats = join(r.root, 'copy-stats.json');
    const coverage = { range: 'copy-bundle:dk', patchId: 'c'.repeat(40), files: ['copy.tsx'] };
    writeFileSync(
      stats,
      JSON.stringify({
        identity: { kind: 'copy-bundle', market: 'dk' },
        coverage,
        stats: { finders: 8 },
      }),
    );
    const res = runRRCapture(
      r.wtDir,
      ['PASS', '--review-method', 'code-review', '--review-stats', stats],
      ENV,
    );
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(r.stored(PLAN).coverage, coverage);
  } finally {
    r.cleanup();
  }
});

test('record-review disposition accepts a copy key and answers the joined finding', () => {
  const r = makeReviewStoreRepo(SLUG);
  try {
    const tip = r.g(r.wtDir, 'rev-parse', 'HEAD').trim();
    const copy = {
      file: 'scripts/b.mjs',
      line: 3,
      summary: 'copy of the bug',
      angle: 'B',
      evidence: 'b.mjs:3',
    };
    copy.key = findingKey(copy.file, copy.line, copy.summary);
    const draft = buildReviewRecord({
      planId: PLAN,
      patchId: reviewKeyPatchId(r.wtDir, tip),
      tip,
      method: { lane: 'gpt-review' },
      writer: { kind: 'runner' },
      findings: [
        {
          file: 'scripts/a.mjs',
          line: 1,
          summary: 'joined bug',
          verdict: 'CONFIRMED',
          copies: [copy],
        },
      ],
    });
    writeReviewRecord(r.mainDir, draft);
    const duplicate = runRRCapture(
      r.wtDir,
      ['disposition', copy.key, draft.findings[0].key, '--fixed'],
      ENV,
    );
    assert.equal(duplicate.status, 2, duplicate.stderr);
    assert.match(duplicate.stderr, /keys name the same finding/);
    assert.equal(r.stored(PLAN).findings[0].disposition, null);

    const result = runRRCapture(r.wtDir, ['disposition', copy.key, '--fixed'], ENV);
    assert.equal(result.status, 0, result.stderr);
    const { findings } = r.stored(PLAN);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].key, draft.findings[0].key);
    assert.deepEqual(findings[0].disposition, { type: 'fixed' });
    assert.deepEqual(findings[0].copies, [copy]);
  } finally {
    r.cleanup();
  }
});
