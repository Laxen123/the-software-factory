import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
// name-pair of a genuinely new module (plan 5742 W1: the review record store on coord/reviews)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeBareOrigin, cloneOf } from '../test-helpers/coord-git-fixtures.mjs';
import { git } from './coord-git.mjs';
import { coordRef } from './coord-refs.mjs';
import { findingKey } from './review-markers.mjs';
import {
  REVIEWS_REF,
  REVIEWS_BRANCH,
  REVIEW_RECORD_SCHEMA_VERSION,
  REVIEW_RECORD_FAMILIES,
  reviewKeyPatchId,
  computeReviewVerdict,
  buildReviewRecord,
  validateReviewRecord,
  readReviewRecord,
  writeReviewRecord,
  updateReviewRecord,
  upsertReviewRecord,
  mergeReviewRecord,
  applyDispositions,
  reviewRecordCurrent,
  reviewRecordPath,
  reviewSubjectId,
} from './review-record-store.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

const g = (dir, ...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' }).trim();
const showOnOrigin = (origin, path) =>
  execFileSync('git', ['--git-dir', origin, 'show', `${REVIEWS_BRANCH}:${path}`], {
    encoding: 'utf8',
  });

const MUST_FIX = {
  file: 'scripts/a.mjs',
  line: 12,
  summary: 'off-by-one in the loop',
  failure_scenario: 'the last item is skipped',
  angle: 'correctness',
  evidence: 'scripts/a.mjs:12',
  verdict: 'CONFIRMED',
  kind: 'correctness',
  preExisting: false,
  preExistingWhy: 'introduced by this branch',
  blocksLand: true,
  blocksLandWhy: 'wrong output',
};
const ADVISORY = {
  file: 'scripts/b.mjs',
  line: 3,
  summary: 'name could be clearer',
  verdict: 'PLAUSIBLE',
  kind: 'style',
};

function recordFor(planId, findings = [], extra = {}) {
  return buildReviewRecord({
    planId,
    patchId: 'abc1234def',
    base: '1111111',
    tip: '2222222',
    findings,
    method: { lane: 'gpt-review', model: 'luna', angles: ['correctness'], counts: { f: 2 } },
    coverage: { correctness: 'ran' },
    contentFingerprint: 'fp-1',
    round: 1,
    writer: { kind: 'runner', sessionId: 's-1', host: 'box' },
    writtenAt: '2026-11-07T12:00:00.000Z',
    ...extra,
  });
}

test('names: the reviews ref and its registered record families', () => {
  assert.equal(REVIEWS_REF, coordRef('reviews'));
  assert.equal(REVIEWS_REF, `refs/heads/${REVIEWS_BRANCH}`);
  assert.equal(REVIEW_RECORD_SCHEMA_VERSION, 1);
  assert.deepEqual(REVIEW_RECORD_FAMILIES, [
    'review',
    'wiki',
    'conclusion',
    'liveCheck',
    'acceptance',
  ]);
});

test('verdict rule: PASS with no findings, NITS for advisory only, BUGS-FOUND for any must-fix', () => {
  assert.equal(computeReviewVerdict([]), 'PASS');
  assert.equal(computeReviewVerdict([ADVISORY]), 'NITS');
  assert.equal(
    computeReviewVerdict([{ ...MUST_FIX, preExisting: true }]),
    'NITS',
    'a confirmed pre-existing finding is advisory',
  );
  assert.equal(computeReviewVerdict([ADVISORY, MUST_FIX]), 'BUGS-FOUND');
  assert.equal(
    computeReviewVerdict([{ file: 'x.mjs', summary: 'untagged' }]),
    'BUGS-FOUND',
    'a finding with no settled verdict fails closed',
  );
});

test('buildReviewRecord: computed verdict, findingKey keys, advisory auto-disposition, kept fields', () => {
  const rec = recordFor('5742', [MUST_FIX, ADVISORY]);
  assert.equal(rec.verdict, 'BUGS-FOUND');
  assert.equal(rec.schemaVersion, 1);
  assert.deepEqual(validateReviewRecord(rec), { ok: true, errors: [] });
  const [must, adv] = rec.findings;
  assert.equal(must.key, findingKey(MUST_FIX.file, MUST_FIX.line, MUST_FIX.summary));
  assert.equal(must.failure_scenario, 'the last item is skipped');
  assert.equal(must.angle, 'correctness');
  assert.equal(must.evidence, 'scripts/a.mjs:12');
  assert.equal(must.disposition, null, 'a must-fix finding stays open');
  assert.equal(adv.disposition.type, 'deferred-by-tag', 'an advisory finding is deferred by tag');
  assert.equal(recordFor('5742', [ADVISORY]).verdict, 'NITS');
  assert.equal(recordFor('5742').verdict, 'PASS');
});

test('buildReviewRecord refuses bad input with a clear error', () => {
  const bad = (extra, rx) =>
    assert.throws(
      () => recordFor('5742', [], extra),
      (e) => e.code === 'INVALID_RECORD' && rx.test(e.message),
    );
  assert.throws(() => recordFor(undefined), /planId/);
  bad({ family: 'unknown' }, /family/);
  bad({ patchId: null }, /patchId/);
  bad({ writer: { kind: 'bogus' } }, /writer\.kind/);
  bad({ verdict: 'PASS' }, /verdict is computed/);
  bad({ method: null }, /method/);
  assert.throws(
    () => recordFor('5742', [MUST_FIX, { ...MUST_FIX, angle: 'other' }]),
    /duplicate finding key/,
  );
});

test('write then read on a second clone; absent ref and absent record read as null', () => {
  const o = makeBareOrigin();
  try {
    assert.deepEqual(readReviewRecord(o.dir, '5742'), { record: null, refTip: null });
    const rec = recordFor('5742', [MUST_FIX, ADVISORY]);
    const res = writeReviewRecord(o.dir, rec);
    assert.ok(res.sha, 'the write published a commit');
    const sib = cloneOf(o.origin);
    const back = readReviewRecord(sib, '5742');
    assert.deepEqual(back.record, rec);
    assert.equal(back.refTip, res.sha);
    const manifest = JSON.parse(showOnOrigin(o.origin, 'manifest.json'));
    assert.deepEqual(manifest, {
      schemaVersion: 1,
      records: {
        '5742/review': {
          patchId: rec.patchId,
          verdict: 'BUGS-FOUND',
          round: 1,
          writtenAt: rec.writtenAt,
        },
      },
    });
    assert.deepEqual(readReviewRecord(sib, '5743'), { record: null, refTip: res.sha });
    assert.equal(writeReviewRecord(o.dir, rec).noop, true, 'rewriting the same record is a no-op');
  } finally {
    o.cleanup();
  }
});

test('reading while the reviews ref is absent prints nothing to stderr', () => {
  const o = makeBareOrigin();
  try {
    const storeUrl = pathToFileURL(join(HERE, 'review-record-store.mjs')).href;
    const script =
      `const m = await import(${JSON.stringify(storeUrl)});` +
      `process.stdout.write(JSON.stringify(m.readReviewRecord(${JSON.stringify(o.dir)}, '5742')));`;
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout), { record: null, refTip: null });
    assert.doesNotMatch(res.stderr, /couldn't find remote ref/);
  } finally {
    o.cleanup();
  }
});

test('a lease rejection re-runs the mutate: a sibling record written mid-push survives', () => {
  const o = makeBareOrigin();
  try {
    writeReviewRecord(o.dir, recordFor('5000'));
    const sib = cloneOf(o.origin);
    let raced = false;
    const racingGit = (dir, args, opts) => {
      if (args[0] === 'push' && !raced) {
        raced = true;
        writeReviewRecord(sib, recordFor('5001', [ADVISORY]));
      }
      return git(dir, args, opts);
    };
    const res = writeReviewRecord(o.dir, recordFor('5742'), { _git: racingGit });
    assert.ok(raced && res.attempts >= 2, 'the first push lost the lease and retried');
    const manifest = JSON.parse(showOnOrigin(o.origin, 'manifest.json'));
    assert.deepEqual(Object.keys(manifest.records), ['5000/review', '5001/review', '5742/review']);
    assert.equal(readReviewRecord(o.dir, '5001').record.verdict, 'NITS');
  } finally {
    o.cleanup();
  }
});

// Carry the stored record's explicit dispositions onto `fresh`, the way the runner's S16 carry does.
const carryFrom = (existing, fresh) =>
  existing
    ? applyDispositions(
        fresh,
        existing.findings
          .filter((f) => f.disposition && f.disposition.type !== 'deferred-by-tag')
          .map((f) => ({ key: f.key, disposition: f.disposition })),
      )
    : fresh;

test('upsertReviewRecord: creates from null, and a lease retry carries from the record it replaces', () => {
  const o = makeBareOrigin();
  try {
    const seen = [];
    const created = upsertReviewRecord(o.dir, '5742', 'review', (existing) => {
      seen.push(existing);
      return recordFor('5742', [MUST_FIX, ADVISORY]);
    });
    assert.deepEqual(seen, [null], 'no stored record: fn gets null');
    assert.equal(created.record.verdict, 'BUGS-FOUND');
    const mustKey = created.record.findings[0].key;

    // A sibling dispositions the must-fix finding after this write's first read, before its push.
    const sib = cloneOf(o.origin);
    let raced = false;
    // front-door-ok: the git subprocess is a real seam; it forces one lease rejection.
    const racingGit = (dir, args, opts) => {
      if (args[0] === 'push' && !raced) {
        raced = true;
        updateReviewRecord(sib, '5742', 'review', (r) =>
          applyDispositions(r, [{ key: mustKey, disposition: { type: 'fixed' } }]),
        );
      }
      return git(dir, args, opts);
    };
    const calls = [];
    const res = upsertReviewRecord(
      o.dir,
      '5742',
      'review',
      (existing) => {
        calls.push(existing?.findings[0].disposition ?? null);
        return carryFrom(existing, recordFor('5742', [MUST_FIX, ADVISORY], { round: 2 }));
      },
      { _git: racingGit },
    );
    assert.ok(raced && res.attempts >= 2, 'the first push lost the lease and retried');
    assert.deepEqual(calls.at(-1), { type: 'fixed' }, 'the retry read the CURRENT stored record');
    const back = readReviewRecord(cloneOf(o.origin), '5742').record;
    assert.equal(back.round, 2);
    assert.deepEqual(
      back.findings[0].disposition,
      { type: 'fixed' },
      'the sibling disposition survives',
    );
    assert.equal(
      upsertReviewRecord(o.dir, '5742', 'review', () => null).noop,
      true,
      'fn returning null is a no-op',
    );
    assert.throws(
      () => upsertReviewRecord(o.dir, '5742', 'review', () => recordFor('5743')),
      (e) => e.code === 'INVALID_RECORD',
    );
  } finally {
    o.cleanup();
  }
});

test('update + applyDispositions; unknown key and missing record are refused', () => {
  const o = makeBareOrigin();
  try {
    const rec = recordFor('5742', [MUST_FIX, ADVISORY]);
    writeReviewRecord(o.dir, rec);
    const mustKey = rec.findings[0].key;
    assert.throws(
      () => applyDispositions(rec, [{ key: 'nope', disposition: { type: 'fixed' } }]),
      (e) => e.code === 'UNKNOWN_KEY' && e.message.includes(mustKey),
    );
    const before = g(o.dir, 'ls-remote', 'origin', REVIEWS_REF);
    assert.throws(
      () =>
        updateReviewRecord(o.dir, '5742', 'review', (r) =>
          applyDispositions(r, [{ key: 'nope', disposition: { type: 'fixed' } }]),
        ),
      (e) => e.code === 'UNKNOWN_KEY',
    );
    assert.equal(g(o.dir, 'ls-remote', 'origin', REVIEWS_REF), before, 'nothing was written');
    updateReviewRecord(o.dir, '5742', 'review', (r) =>
      applyDispositions(r, [{ key: mustKey, disposition: { type: 'fixed' } }]),
    );
    const back = readReviewRecord(cloneOf(o.origin), '5742').record;
    assert.deepEqual(back.findings[0].disposition, { type: 'fixed' });
    assert.equal(back.findings[1].disposition.type, 'deferred-by-tag');
    assert.equal(back.verdict, 'BUGS-FOUND', 'a disposition does not change the verdict');
    assert.equal(
      updateReviewRecord(o.dir, '5742', 'review', () => null).noop,
      true,
      'fn returning null is a no-op',
    );
    assert.throws(
      () => updateReviewRecord(o.dir, '5999', 'review', (r) => r),
      (e) => e.code === 'NO_RECORD',
    );
  } finally {
    o.cleanup();
  }
});

test('reviewRecordCurrent compares the record key to the given patch-id', () => {
  const rec = recordFor('5742');
  assert.equal(reviewRecordCurrent(rec, 'abc1234def'), true);
  assert.equal(reviewRecordCurrent(rec, 'ffff000'), false);
  assert.equal(reviewRecordCurrent(null, 'abc1234def'), false);
  assert.equal(reviewRecordCurrent(rec, null), false);
});

test('a malformed stored record is a fault, not absence; an unreachable origin throws', () => {
  const o = makeBareOrigin();
  try {
    const raw = cloneOf(o.origin);
    g(raw, 'checkout', '-q', '--orphan', REVIEWS_BRANCH);
    g(raw, 'rm', '-rq', '--cached', '.');
    const p = join(raw, 'records', '5742', 'review.json');
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, '{"schemaVersion":1,"planId":"5742","family":"review"}\n');
    g(raw, 'add', 'records');
    g(raw, 'commit', '-qm', 'malformed');
    g(raw, 'push', '-q', 'origin', `HEAD:${REVIEWS_REF}`);
    assert.throws(
      () => readReviewRecord(o.dir, '5742'),
      (e) => e.code === 'MALFORMED_RECORD',
    );
    // An upsert refuses a malformed record unless told to replace it; then fn gets null.
    assert.throws(
      () => upsertReviewRecord(o.dir, '5742', 'review', () => recordFor('5742')),
      (e) => e.code === 'MALFORMED_RECORD',
    );
    let got;
    const replaced = upsertReviewRecord(
      o.dir,
      '5742',
      'review',
      (existing, { malformed }) => {
        got = { existing, code: malformed?.code };
        return recordFor('5742');
      },
      { replaceMalformed: true },
    );
    assert.deepEqual(got, { existing: null, code: 'MALFORMED_RECORD' });
    assert.equal(replaced.malformed.code, 'MALFORMED_RECORD');
    assert.equal(readReviewRecord(o.dir, '5742').record.verdict, 'PASS');
    g(o.dir, 'remote', 'set-url', 'origin', join(o.origin, '..', 'no-such-origin.git'));
    assert.throws(
      () => readReviewRecord(o.dir, '5742'),
      (e) => e.code === 'FETCH_FAULT' && /no-such-origin/.test(e.message),
    );
  } finally {
    o.cleanup();
  }
});

test('reviewKeyPatchId covers reviewable paths only', () => {
  const o = makeBareOrigin();
  try {
    const commit = (files, msg) => {
      for (const [rel, body] of Object.entries(files)) {
        mkdirSync(dirname(join(o.dir, rel)), { recursive: true });
        writeFileSync(join(o.dir, rel), body);
      }
      g(o.dir, 'add', '-A');
      g(o.dir, 'commit', '-qm', msg);
      return g(o.dir, 'rev-parse', 'HEAD');
    };
    g(o.dir, 'checkout', '-q', '-b', 'feat');
    const docsOnly = commit({ 'docs/x.md': '# x\n' }, 'docs');
    assert.equal(reviewKeyPatchId(o.dir, docsOnly), 'empty', 'no reviewable path gives empty');
    const k1 = reviewKeyPatchId(o.dir, commit({ 'scripts/a.mjs': 'export const a = 1;\n' }, 'a'));
    assert.match(k1, /^[0-9a-f]{6,64}$/);
    const k2 = reviewKeyPatchId(o.dir, commit({ 'docs/x.md': '# x changed\n' }, 'docs again'));
    assert.equal(k2, k1, 'a docs-only commit leaves the key unchanged');
    const k3 = reviewKeyPatchId(
      o.dir,
      commit({ 'scripts/a.test.mjs': 'export const t = 1;\n' }, 'test'),
    );
    assert.equal(k3, k1, 'a test-only commit leaves the key unchanged');
    const k4 = reviewKeyPatchId(o.dir, commit({ 'scripts/a.mjs': 'export const a = 2;\n' }, 'a2'));
    assert.notEqual(k4, k1, 'a commit to scripts/a.mjs changes the key');
    assert.equal(
      reviewKeyPatchId(o.dir, 'HEAD', { base: 'HEAD' }),
      'empty',
      'base = tip has no range',
    );
  } finally {
    o.cleanup();
  }
});

test('reviewSubjectId: plan slug -> plan id, batch slug -> whole slug, anything else -> null (S15)', () => {
  assert.equal(reviewSubjectId('5742-Coord-runner-owned-review-record'), '5742');
  assert.equal(reviewSubjectId('5742'), '5742');
  assert.equal(reviewSubjectId('042-Foo-bar'), '042');
  assert.equal(reviewSubjectId('batch-coord-5742-5743'), 'batch-coord-5742-5743');
  assert.equal(reviewSubjectId('42-Foo'), null, 'fewer than 3 digits is no plan id');
  assert.equal(reviewSubjectId('2932-1-x'), null, 'a digit after the dash is no plan id');
  assert.equal(reviewSubjectId('fix-something'), null);
  assert.equal(reviewSubjectId('batch-../x'), null, 'a path-escaping batch slug is refused');
  assert.equal(reviewSubjectId(''), null);
  assert.equal(reviewSubjectId(undefined), null);
});

test('a batch slug is a valid record id end to end; path-escaping ids are refused', () => {
  const slug = 'batch-coord-5742-5743';
  assert.equal(reviewRecordPath(slug), `records/${slug}/review.json`);
  for (const bad of ['batch-../../x', 'batch-a/b', '../5742', 'batch-', 'feature-x'])
    assert.throws(
      () => reviewRecordPath(bad),
      (e) => e.code === 'INVALID_RECORD',
      bad,
    );
  const rec = recordFor(slug, [MUST_FIX]);
  assert.equal(rec.planId, slug);
  assert.deepEqual(validateReviewRecord(rec), { ok: true, errors: [] });
  assert.equal(validateReviewRecord({ ...rec, planId: 'batch-a/../b' }).ok, false);
  const o = makeBareOrigin();
  try {
    writeReviewRecord(o.dir, rec);
    const back = readReviewRecord(cloneOf(o.origin), reviewSubjectId(slug));
    assert.deepEqual(back.record, rec);
    const key = findingKey(MUST_FIX.file, MUST_FIX.line, MUST_FIX.summary);
    const upd = updateReviewRecord(o.dir, slug, 'review', (r) =>
      applyDispositions(r, [{ key, disposition: { type: 'fixed' } }]),
    );
    assert.equal(upd.record.findings[0].disposition.type, 'fixed');
    assert.ok(JSON.parse(showOnOrigin(o.origin, 'manifest.json')).records[`${slug}/review`]);
  } finally {
    o.cleanup();
  }
});

import { isConclusionPath, isWikiPath } from './reviewable-paths.mjs';

test('family key scopes retain the former wiki and conclusion invalidations', () => {
  const configs = [
    {
      seedShardDir: 'data/shards',
      seedLaneFile: 'data/lane.json',
      wikiSubjectPatterns: ['^subjects/'],
    },
    { seedShardDir: 'old/shards', wikiSubjectPatterns: ['^policy-subjects/'] },
  ];
  for (const path of [
    'scripts/tool.mjs',
    'data/shards/a.json',
    'data/lane.json',
    'old/shards/a.json',
    'subjects/README.md',
    'subjects/a.test.mjs',
    'policy-subjects/README.md',
  ])
    assert.equal(isWikiPath(path, configs), true, path);
  for (const path of ['docs/README.md', 'scripts/tool.test.mjs']) {
    assert.equal(isWikiPath(path, configs), false, path);
    assert.equal(isConclusionPath(path), false, path);
  }
  assert.equal(isConclusionPath('scripts/tool.mjs'), true);
});

test('non-review records keep the writer decision and detail, validated by the family vocabulary', () => {
  for (const [family, verdict] of [
    ['wiki', 'SKIP'],
    ['conclusion', 'UNDERDETERMINED'],
    ['liveCheck', 'BLOCKED'],
  ]) {
    const input = {
      planId: '5787',
      family,
      verdict,
      detail: 'why / recipes=a,b',
      patchId: 'empty',
      method: { lane: 'self-attested' },
      writer: { kind: 'self-attested' },
    };
    const record = buildReviewRecord(input);
    assert.equal(record.verdict, verdict);
    assert.equal(record.detail, input.detail);
    assert.equal(validateReviewRecord(record).ok, true);
    assert.throws(() => buildReviewRecord({ ...input, verdict: 'WRONG' }), /not a .* verdict/);
  }
});

import { registerLiveCheckPaths } from './reviewable-paths.mjs';
registerLiveCheckPaths(
  (path) => path === 'frontend/src/page.tsx' || path === 'docs/feature-recipes/a.md',
);
import { familyKeyPatchId } from './review-record-store.mjs';

test('family patch-id keys change on exactly the wiki, conclusion and recipe scopes', () => {
  const o = makeBareOrigin();
  try {
    const commit = (files) => {
      for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(o.dir, path)), { recursive: true });
        writeFileSync(join(o.dir, path), text);
      }
      g(o.dir, 'add', '-A');
      g(o.dir, 'commit', '-qm', 'key scope fixture');
    };
    commit({
      'coord.config.json': JSON.stringify({
        seedShardDir: 'data/shards',
        seedLaneFile: 'data/lane.json',
        wikiSubjectPatterns: ['^subjects/'],
      }),
      'docs/feature-recipes/a.md':
        '---\nid: a\ntitle: a\nfeatures: ["1. Landing experience"]\nroutes: ["/"]\nwatches: ["frontend/src/page.tsx"]\ntier: feature\n---\n\nExpect: page.\n\n```steps\n- goto: /\n- shot: page\n```\n',
    });
    const base = g(o.dir, 'rev-parse', 'HEAD');
    const policy = {
      seedShardDir: 'policy/shards',
      seedLaneFile: 'policy/lane.json',
      wikiSubjectPatterns: ['^policy/subjects/'],
    };
    const keys = () =>
      Object.fromEntries(
        ['review', 'wiki', 'conclusion', 'liveCheck'].map((f) => [
          f,
          familyKeyPatchId(o.dir, 'HEAD', f, { base, policy }),
        ]),
      );
    let before = keys();
    assert.ok(Object.values(before).every((k) => k === 'empty'));
    for (const path of ['docs/note.md', 'scripts/a.test.mjs']) {
      commit({ [path]: '// unrelated\n' });
      assert.deepEqual(keys(), before, path);
    }
    for (const path of [
      'data/shards/a.json',
      'data/lane.json',
      'subjects/README.md',
      'subjects/a.test.mjs',
      'policy/shards/a.json',
      'policy/lane.json',
      'policy/subjects/a.md',
    ]) {
      commit({ [path]: path.endsWith('.json') ? '{}\n' : '// subject data\n' });
      const after = keys();
      assert.notEqual(after.wiki, before.wiki, path);
      if (path.endsWith('.json')) assert.notEqual(after.conclusion, before.conclusion, path);
      else assert.equal(after.conclusion, before.conclusion, path);
      for (const f of ['review', 'liveCheck']) assert.equal(after[f], before[f], `${path}: ${f}`);
      before = after;
    }
    commit({ 'scripts/feature.mjs': 'export const feature = 1;\n' });
    let after = keys();
    for (const f of ['review', 'wiki', 'conclusion']) assert.notEqual(after[f], before[f], f);
    assert.notEqual(after.conclusion, after.review, 'conclusion also includes seed edits');
    assert.equal(after.liveCheck, before.liveCheck);
    before = after;
    commit({ 'frontend/src/page.tsx': 'export default function Page() { return "page"; }\n' });
    after = keys();
    assert.notEqual(after.liveCheck, before.liveCheck, 'watched source');
    before = after;
    commit({
      'docs/feature-recipes/a.md':
        '---\nid: a\ntitle: a revised\nfeatures: ["1. Landing experience"]\nroutes: ["/"]\nwatches: ["frontend/src/page.tsx"]\ntier: feature\n---\n\nExpect: revised page.\n\n```steps\n- goto: /\n- shot: page\n```\n',
    });
    after = keys();
    assert.notEqual(after.liveCheck, before.liveCheck, 'recipe oracle itself');
    assert.equal(after.review, before.review);
    assert.equal(after.wiki, before.wiki);
  } finally {
    o.cleanup();
  }
});

for (const baseHasConfig of [true, false]) {
  test(`family keys ignore working tree when tip has no config (base config: ${baseHasConfig})`, () => {
    const o = makeBareOrigin();
    try {
      if (baseHasConfig) {
        writeFileSync(
          join(o.dir, 'coord.config.json'),
          JSON.stringify({
            seedShardDir: 'base-seed',
            wikiSubjectPatterns: ['^base-subjects/'],
          }),
        );
        g(o.dir, 'add', '-A');
        g(o.dir, 'commit', '-qm', 'base policy');
      }
      const base = g(o.dir, 'rev-parse', 'HEAD');
      if (baseHasConfig) g(o.dir, 'rm', 'coord.config.json');
      mkdirSync(join(o.dir, 'local-subjects'), { recursive: true });
      mkdirSync(join(o.dir, 'local-seed'), { recursive: true });
      writeFileSync(join(o.dir, 'local-subjects/a.md'), 'subject\n');
      writeFileSync(join(o.dir, 'local-seed/a.json'), '{}\n');
      g(o.dir, 'add', '-A');
      g(o.dir, 'commit', '-qm', 'no config at tip');
      const keys = () =>
        ['wiki', 'conclusion'].map((f) => familyKeyPatchId(o.dir, 'HEAD', f, { base }));
      const before = keys();
      assert.deepEqual(before, ['empty', 'empty']);
      writeFileSync(
        join(o.dir, 'coord.config.json'),
        JSON.stringify({
          seedShardDir: 'local-seed',
          wikiSubjectPatterns: ['^local-subjects/'],
        }),
      );
      assert.deepEqual(keys(), before, 'uncommitted config must not change either family key');
    } finally {
      o.cleanup();
    }
  });
}

test('same-key merge keeps missing findings and dispositions; different keys replace', () => {
  const stored = recordFor('5800', [
    { ...MUST_FIX, disposition: { type: 'fixed' } },
    { ...MUST_FIX, summary: 'still open' },
  ]);
  const draft = recordFor('5800', [], {
    writer: { kind: 'self-attested' },
    method: { lane: 'self-read' },
  });
  const merged = mergeReviewRecord(draft, stored);
  assert.equal(merged.verdict, 'BUGS-FOUND');
  assert.equal(merged.findings.length, 2);
  assert.equal(merged.findings[0].disposition.type, 'fixed');
  assert.equal(merged.findings[1].disposition, null);
  assert.equal(mergeReviewRecord({ ...draft, patchId: 'b'.repeat(40) }, stored).findings.length, 0);
});

// plan 6584: the runner's noise mark rides the record as one optional field, in no key and no verdict.
test('noise mark: written and read back, bad values absent, verdict and keys unchanged', () => {
  const marked = { ...ADVISORY, noise: 'test-could-be-faster-or-folded' };
  const rec = recordFor('6584', [MUST_FIX, marked]);
  const plain = recordFor('6584', [MUST_FIX, ADVISORY]);
  assert.deepEqual(validateReviewRecord(rec), { ok: true, errors: [] });
  assert.equal(rec.findings[1].noise, 'test-could-be-faster-or-folded');
  assert.equal('noise' in rec.findings[0], false, 'an unmarked finding carries no noise field');
  assert.equal(rec.verdict, plain.verdict);
  assert.deepEqual(
    rec.findings.map((f) => f.key),
    plain.findings.map((f) => f.key),
  );
  for (const bad of ['', '   ', 7, null, {}, ['x']]) {
    const r = recordFor('6584', [{ ...ADVISORY, noise: bad }]);
    assert.equal(
      'noise' in r.findings[0],
      false,
      `noise ${JSON.stringify(bad)} is stored as absent`,
    );
  }
  // A round-trip through the builder (what a read and a rewrite do) keeps the field.
  const again = recordFor('6584', rec.findings);
  assert.equal(again.findings[1].noise, 'test-could-be-faster-or-folded');
});

test('noise mark: the same-key merge takes the draft as it is, never a stale stored mark', () => {
  // review 6a4279: round 1 marked F, parking failed before its disposition, round 2 left F unmarked.
  // Keeping round 1's mark would send F to noise.md with no ledger line though the latest call declined it.
  const stored = recordFor('6584', [{ ...ADVISORY, noise: 'number-in-code-names-no-source' }]);
  const draft = recordFor('6584', [ADVISORY]);
  const merged = mergeReviewRecord(draft, stored);
  assert.equal('noise' in merged.findings[0], false);
  const redrafted = recordFor('6584', [{ ...ADVISORY, noise: 'test-could-be-faster-or-folded' }]);
  assert.equal(
    mergeReviewRecord(redrafted, stored).findings[0].noise,
    'test-could-be-faster-or-folded',
    "the draft's own mark wins",
  );
});

test('noise mark: a stored finding the redraft no longer carries keeps no mark', () => {
  // review 03d4b6: the missing-findings carry-over must not keep a mark the latest call never saw.
  const stored = recordFor('6584', [
    { ...ADVISORY, noise: 'number-in-code-names-no-source' },
    MUST_FIX,
  ]);
  const draft = recordFor('6584', [MUST_FIX]);
  const merged = mergeReviewRecord(draft, stored);
  const carried = merged.findings.find((f) => f.summary === ADVISORY.summary);
  assert.ok(carried, 'the missing finding is still carried over');
  assert.equal('noise' in carried, false);
});

const PLAN_DECISION = { planId: '7531', section: 'S1', quote: 'The step only reports.' };
const asCopy = ({ file, line, angle, summary, evidence }) => ({
  key: findingKey(file, line, summary),
  file,
  line,
  angle,
  summary,
  ...(evidence === undefined ? {} : { evidence }),
});

test('A12: same-key join keeps one finding and carries explicit answers in lead then stored order', () => {
  const first = { ...MUST_FIX, summary: 'first copy', evidence: undefined };
  const second = { ...MUST_FIX, summary: 'second copy', line: 19 };
  const copies = [asCopy(second), asCopy(first)];
  const firstAnswer = { type: 'wontfix', reason: 'first answer' };
  const secondAnswer = { type: 'plan', planId: '7532' };
  const leadAnswer = { type: 'fixed' };
  const draft = recordFor('7531', [{ ...MUST_FIX, copies, planDecision: PLAN_DECISION }]);
  const stored = (disposition) =>
    recordFor('7531', [
      { ...first, disposition: firstAnswer },
      { ...second, disposition: secondAnswer },
      { ...MUST_FIX, disposition },
    ]);
  for (const [priorLeadAnswer, expected] of [
    [null, firstAnswer],
    [leadAnswer, leadAnswer],
  ]) {
    const merged = mergeReviewRecord(draft, stored(priorLeadAnswer));
    assert.equal(merged.findings.length, 1);
    assert.equal(merged.findings[0].key, draft.findings[0].key);
    assert.deepEqual(merged.findings[0].copies, copies);
    assert.deepEqual(merged.findings[0].disposition, expected);
  }

  const answeredDraft = recordFor('7531', [{ ...MUST_FIX, copies, disposition: secondAnswer }]);
  assert.deepEqual(
    mergeReviewRecord(answeredDraft, stored(leadAnswer)).findings[0].disposition,
    secondAnswer,
  );
  const answeredByCopy = applyDispositions(draft, [
    { key: copies[0].key, disposition: leadAnswer },
  ]);
  assert.deepEqual(answeredByCopy.findings[0].disposition, leadAnswer);
  assert.deepEqual(answeredByCopy.findings[0].planDecision, PLAN_DECISION);
});

// plan 8478: the trace of a must-fix finding closed by hand, one optional field beside its answer.
const CLOSURE = { answer: 'fixed', round: 1, head: 'a'.repeat(40), fileChanged: false };
const CLOSED = { ...MUST_FIX, disposition: { type: 'fixed' }, closure: CLOSURE };

test('closure: a record that carries one is valid, and one that fits no answer is not kept', () => {
  const rec = recordFor('8478', [CLOSED]);
  assert.deepEqual(rec.findings[0].closure, CLOSURE);
  assert.deepEqual(validateReviewRecord(rec), { ok: true, errors: [] });
  assert.equal(rec.verdict, 'BUGS-FOUND');
  for (const finding of [
    { ...CLOSED, disposition: null },
    { ...CLOSED, disposition: { type: 'wontfix', reason: 'by design' } },
    { ...CLOSED, closure: 'fixed' },
    { ...CLOSED, closure: ['fixed'] },
    { ...CLOSED, closure: null },
  ])
    assert.equal('closure' in recordFor('8478', [finding]).findings[0], false);
});

test('closure: a same-key merge keeps it with the answer it belongs to', () => {
  const stored = recordFor('8478', [CLOSED]);
  const redrafted = mergeReviewRecord(recordFor('8478', [MUST_FIX]), stored);
  assert.deepEqual(redrafted.findings[0].closure, CLOSURE);
  const unseen = mergeReviewRecord(recordFor('8478', [ADVISORY]), stored);
  assert.deepEqual(
    unseen.findings.find((f) => f.summary === MUST_FIX.summary).closure,
    CLOSURE,
    'a finding the redraft did not see keeps both',
  );

  // An answer taken from another finding brings that finding's trace, or none.
  const first = { ...MUST_FIX, summary: 'first copy', evidence: undefined };
  const lead = { ...MUST_FIX, copies: [asCopy(first)] };
  const fromCopy = mergeReviewRecord(
    recordFor('8478', [lead]),
    recordFor('8478', [{ ...first, disposition: { type: 'fixed' }, closure: CLOSURE }]),
  );
  assert.deepEqual(fromCopy.findings[0].closure, CLOSURE);
  const untraced = mergeReviewRecord(
    recordFor('8478', [{ ...lead, disposition: { type: 'fixed' } }]),
    recordFor('8478', [CLOSED]),
  );
  assert.equal('closure' in untraced.findings[0], false, "the draft's own answer has no trace");
  const priorUntraced = mergeReviewRecord(
    recordFor('8478', [CLOSED]),
    recordFor('8478', [{ ...MUST_FIX, disposition: { type: 'fixed' } }]),
  );
  assert.equal('closure' in priorUntraced.findings[0], false, 'nor has the prior answer');
});

test('closure: applying an answer replaces it, and reopening or a plan removes it', () => {
  const rec = recordFor('8478', [CLOSED]);
  const { key } = rec.findings[0];
  const later = { answer: 'wontfix', round: 2, head: 'b'.repeat(40) };
  const wontfix = { type: 'wontfix', reason: 'by design' };
  const next = applyDispositions(rec, [{ key, disposition: wontfix, closure: later }]);
  assert.deepEqual(next.findings[0].closure, later);
  assert.equal(
    JSON.stringify(recordFor('8478', next.findings).findings),
    JSON.stringify(next.findings),
    'an edited record and a rebuilt one are the same bytes',
  );
  for (const disposition of [null, { type: 'plan', planId: '5800' }, { type: 'fixed' }])
    assert.equal(
      'closure' in applyDispositions(rec, [{ key, disposition }]).findings[0],
      false,
      JSON.stringify(disposition),
    );
});

test('same-key merge drops carried plan decisions and frees copies claimed by the latest run', () => {
  const copyFinding = { ...MUST_FIX, summary: 'also found separately' };
  const existing = recordFor('7531', [
    { ...MUST_FIX, planDecision: PLAN_DECISION, copies: [asCopy(copyFinding)] },
  ]);
  const draft = recordFor('7531', [copyFinding]);
  const merged = mergeReviewRecord(draft, existing);
  assert.equal(merged.findings.length, 2);
  const carried = merged.findings.find((finding) => finding.summary === MUST_FIX.summary);
  assert.equal(Object.hasOwn(carried, 'planDecision'), false);
  assert.equal(Object.hasOwn(carried, 'copies'), false);
  assert.equal(carried.disposition, null);
  assert.equal(merged.verdict, 'BUGS-FOUND');
});

test('A13: builders drop and validation refuses runner-only finding fields on other writers', () => {
  const raw = {
    ...MUST_FIX,
    planDecision: PLAN_DECISION,
    copies: [asCopy({ ...MUST_FIX, summary: 'another angle' })],
  };
  const runner = recordFor('7531', [raw]);
  for (const kind of ['self-attested', 'imported']) {
    const writer = { ...runner.writer, kind };
    const built = recordFor('7531', [raw], { writer });
    assert.equal(built.verdict, 'BUGS-FOUND');
    for (const field of ['planDecision', 'copies']) {
      assert.equal(Object.hasOwn(built.findings[0], field), false);
      const forged = {
        ...built,
        findings: [{ ...built.findings[0], [field]: runner.findings[0][field] }],
      };
      const result = validateReviewRecord(forged);
      assert.equal(result.ok, false);
      assert.match(result.errors.join('\n'), new RegExp(field + '.*runner writer'));
    }
  }
});

test('copy keys must belong to exactly one lead and cannot also be a finding key', () => {
  const anotherFinding = { ...MUST_FIX, summary: 'another angle' };
  const copy = asCopy(anotherFinding);
  const lead = { ...MUST_FIX, copies: [copy] };
  assert.throws(() => recordFor('7531', [lead, anotherFinding]), /also a finding key/);
  assert.throws(
    () => recordFor('7531', [lead, { ...lead, summary: 'different lead' }]),
    /copy key .* is repeated/,
  );
  assert.throws(
    () => recordFor('7531', [{ ...lead, copies: [{ ...copy, key: 'wrong' }] }]),
    /valid finding identity and key/,
  );
});

test('acceptance records require runner provenance, valid answers and empty findings', () => {
  const line = {
    label: 'A6',
    planId: '7531',
    text: 'The runner answers for docs-only changes.',
    answer: 'met',
    evidence: 'scripts/coord/acceptance-check.test.mjs:10',
  };
  const fields = {
    family: 'acceptance',
    verdict: 'ALL-MET',
    acceptanceLines: [line],
    unplannedFiles: [{ path: 'docs/example.md', reading: 'Adds an example.' }],
    shardChangeCount: 0,
  };
  const build = (overrides, findings = []) =>
    recordFor('7531', findings, { ...fields, ...overrides });
  const rec = build();
  assert.equal(reviewRecordPath('7531', 'acceptance'), 'records/7531/acceptance.json');
  assert.deepEqual(rec.acceptanceLines, [line]);
  assert.deepEqual(rec.unplannedFiles, fields.unplannedFiles);
  assert.equal(rec.shardChangeCount, 0);
  assert.deepEqual(validateReviewRecord(rec), { ok: true, errors: [] });
  for (const answer of ['not met', 'cannot tell from the branch'])
    assert.equal(
      build({ verdict: 'GAPS', acceptanceLines: [{ ...line, answer }] }).verdict,
      'GAPS',
    );
  assert.deepEqual(
    build({ verdict: 'NOTHING-TO-COMPARE', acceptanceLines: [] }).acceptanceLines,
    [],
  );
  assert.throws(() => build({ verdict: 'PASS' }), /acceptance verdict/);
  assert.throws(() => build({ verdict: 'NOTHING-TO-COMPARE' }), /requires empty acceptanceLines/);
  for (const kind of ['self-attested', 'imported'])
    assert.throws(() => build({ writer: { kind } }), /require a runner writer/);
  assert.throws(() => build({}, [MUST_FIX]), /acceptance findings must be empty/);
  assert.throws(() => build({ contentFingerprint: null }), /acceptance contentFingerprint/);
  assert.throws(() => build({ acceptanceLines: {} }), /acceptanceLines must be an array/);
  for (const invalid of [
    { evidence: ' ' },
    { answer: 'unknown' },
    { label: 1 },
    { text: null },
    { planId: '' },
  ])
    assert.throws(
      () => build({ acceptanceLines: [{ ...line, ...invalid }] }),
      /acceptanceLines\[0\]/,
    );
  assert.throws(() => build({ unplannedFiles: null }), /unplannedFiles must be an array/);
  assert.throws(() => build({ unplannedFiles: [{ path: 'docs/a.md' }] }), /unplannedFiles\[0\]/);
  for (const shardChangeCount of [-1, 0.5, '1'])
    assert.throws(() => build({ shardChangeCount }), /non-negative integer/);
});

test('acceptance patch-id includes docs, tests and source changes', () => {
  const o = makeBareOrigin();
  try {
    const base = g(o.dir, 'rev-parse', 'HEAD');
    const key = (family) => familyKeyPatchId(o.dir, 'HEAD', family, { base });
    assert.equal(key('acceptance'), 'empty');
    let previous = 'empty';
    for (const path of ['docs/example.md', 'scripts/a.test.mjs', 'scripts/a.mjs']) {
      mkdirSync(dirname(join(o.dir, path)), { recursive: true });
      writeFileSync(join(o.dir, path), '// example change\n');
      g(o.dir, 'add', '--', path);
      g(o.dir, 'commit', '-qm', 'add fixture file');
      const current = key('acceptance');
      assert.match(current, /^[0-9a-f]+$/);
      assert.notEqual(current, previous, path);
      previous = current;
      if (path !== 'scripts/a.mjs') assert.equal(key('review'), 'empty', path);
    }
  } finally {
    o.cleanup();
  }
});
