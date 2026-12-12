// scripts/coord/review-markers.test.mjs — moved from scripts/done-worktree-lib.test.mjs
// (plan 3959 T2), alongside every function/const it exercises: session-entry resolution, the
// sha-pinned marker family, and the findings-sidecar/disposition machinery.
//
// findingsGate itself (and its wiki/conclusion-marker-delegate siblings) stay tested in
// done-worktree-lib.test.mjs — those are land-spine gates (SEAM-coded), not generic marker
// plumbing, so this file never imports them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildReviewRecord } from './review-record-store.mjs';
import { derivePaths, LEGACY_PATHS } from './coord-config.mjs';
import {
  sameCommitSha,
  REVIEW_METHODS,
  REVIEW_FANOUT_METHODS,
  REVIEW_ENGINES,
  reviewEngineByName,
  reviewEngineByCliBasename,
  reviewEngineByWorkflowName,
  inferReviewEngineFromStats,
  MARKER_FAMILIES,
  SESSION_BRANCH_LINE_PATTERN,
  normalizeMarkerPatchId,
  markerRegExp,
  parseMarkerAny,
  markerIdentityMatch,
  findingKey,
  malformedFindingPathText,
  normalizeRounds,
  normalizeDisposition,
  parseFindingsRecord,
  isMustFixFinding,
  classifyFinding,
  planIdInTree,
  findingsSidecarPath,
  isArchiveSessionPath,
  isSessionEntryPath,
  sessionEntryPathspec,
  sessionEntryAnchor,
  sessionEntryOwnerSlug,
  rankSessionFiles,
  pickSessionFile,
  resolveSessionEntry,
  markerLineOf,
  resolveSessionChainOverRefs,
  originFirstCandidates,
  isGitPathAbsentError,
  isFsPathAbsentError,
  gitGrepNoMatch,
  assertSessionEntryOwner,
  sessionEntryOwnerMessage,
  ambiguousSessionEntryMessage,
  REVIEW_LANE_ALIASES,
  canonicalReviewLane,
} from './review-markers.mjs';

// ── shared fixtures (module scope, mirroring done-worktree-lib.test.mjs's own) ──────────────
const SHA = 'abc1234def5678901234567890abcdef12345678';
const PID = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const PID2 = 'ffeeddccbbaa99887766554433221100aabbccdd';
const REV = MARKER_FAMILIES.review;
const F1 = {
  file: 'backend/src/a.ts',
  line: 10,
  summary: 'null deref on cold cache',
  verdict: 'CONFIRMED',
  kind: 'correctness',
};
const F2 = {
  file: 'backend/src/b.ts',
  line: 20,
  summary: 'reimplements existing helper',
  verdict: 'PLAUSIBLE',
  kind: 'cleanup',
};

const P2838 = derivePaths('docs/handoff');
const SD = 'docs/handoff/sessions';

// A fake `grep(pattern, pathspec)` over an in-memory {path: content} corpus — the same contract
// the two real callers implement (`git grep -l -F <pattern> <ref> -- <pathspec…>`, '' on no match).
function fakeGrep(corpus) {
  return (pattern, pathspec, mode) => {
    const restrictTo = pathspec.some((s) => s.endsWith('/*.md')) ? null : new Set(pathspec);
    // 'regex' patterns are line-anchored EREs (git grep -E is per LINE, so `^` binds to a line)
    const hit =
      mode === 'regex'
        ? (c) => c.split('\n').some((line) => new RegExp(pattern).test(line))
        : (c) => c.includes(pattern);
    return Object.entries(corpus)
      .filter(([p]) => (restrictTo ? restrictTo.has(p) : true))
      .filter(([, c]) => hit(c))
      .map(([p]) => `HEAD:${p}`)
      .join('\n');
  };
}

// the entry-content reader the real callers back with `git show <ref>:<path>`
const fakeRead = (corpus) => (p) => {
  if (!(p in corpus)) throw new Error(`no such path ${p}`);
  return corpus[p];
};

const entry = (slug, extra = '') =>
  `# session\n\n**Branch:** \`worktree-${slug}\` · worktree \`.claude/worktrees/x\`\n${extra}`;

test('findingKey: stable + sensitive to file/line/summary', () => {
  const k = findingKey(F1.file, F1.line, F1.summary);
  assert.equal(k, findingKey(F1.file, F1.line, F1.summary)); // deterministic
  assert.notEqual(k, findingKey(F1.file, 11, F1.summary)); // line matters
  assert.notEqual(k, findingKey('other.ts', F1.line, F1.summary)); // file matters
  assert.notEqual(k, findingKey(F1.file, F1.line, 'different')); // summary matters
  assert.equal(k, findingKey(F1.file, F1.line, '  ' + F1.summary + '  ')); // summary trimmed
});

test('normalizeRounds: the one coercion — positive integers pass, everything else floors to 1', () => {
  assert.equal(normalizeRounds(1), 1);
  assert.equal(normalizeRounds(9), 9);
  // Number.MAX_SAFE_INTEGER + 1 is an `isInteger` that can no longer be incremented, so it
  // would freeze the counter below the cap forever — out of domain, same as a negative.
  for (const bad of [0, -1, -7, 2.5, '3', null, undefined, NaN, Infinity, {}, [], 2 ** 53]) {
    assert.equal(normalizeRounds(bad), 1, `${String(bad)} should floor to 1`);
  }
});

test('parseFindingsRecord: rounds absent (legacy) or non-integer parses as 1, never throws', () => {
  assert.equal(parseFindingsRecord(JSON.stringify({ sha: SHA, findings: [] })).rounds, 1);
  assert.equal(
    parseFindingsRecord(JSON.stringify({ sha: SHA, findings: [], rounds: 4 })).rounds,
    4,
  );
  assert.equal(
    parseFindingsRecord(JSON.stringify({ sha: SHA, findings: [], rounds: 'four' })).rounds,
    1,
  );
  assert.equal(
    parseFindingsRecord(JSON.stringify({ sha: SHA, findings: [], rounds: 2.7 })).rounds,
    1,
  );
});

test('normalizeDisposition: plan requires planId, wontfix requires reason, fixed bare', () => {
  assert.deepEqual(normalizeDisposition({ type: 'plan', planId: '1234' }), {
    type: 'plan',
    planId: '1234',
  });
  assert.equal(normalizeDisposition({ type: 'plan' }), null); // no planId
  assert.deepEqual(normalizeDisposition({ type: 'wontfix', reason: 'low value' }), {
    type: 'wontfix',
    reason: 'low value',
  });
  assert.equal(normalizeDisposition({ type: 'wontfix' }), null); // no reason
  assert.equal(normalizeDisposition({ type: 'wontfix', reason: '  ' }), null); // blank reason
  assert.deepEqual(normalizeDisposition({ type: 'fixed' }), { type: 'fixed' });
  assert.equal(normalizeDisposition(null), null);
  assert.equal(normalizeDisposition({ type: 'nope' }), null);
});

test('normalizeDisposition: deferred-by-tag keeps both tags and its reason', () => {
  assert.deepEqual(
    normalizeDisposition({
      type: 'deferred-by-tag',
      preExisting: true,
      blocksLand: false,
      reason: 'preExisting=true: unchanged line; blocksLand=false: warning only',
    }),
    {
      type: 'deferred-by-tag',
      preExisting: true,
      blocksLand: false,
      reason: 'preExisting=true: unchanged line; blocksLand=false: warning only',
    },
  );
});

test('plan 2942: normalizeDisposition keeps a STRING observed pointer and drops every non-string', () => {
  assert.deepEqual(normalizeDisposition({ type: 'plan', planId: '2951', observed: 'wave-B b2' }), {
    type: 'plan',
    planId: '2951',
    observed: 'wave-B b2',
  });
  // Trimmed, and a blank pointer is no pointer.
  assert.deepEqual(normalizeDisposition({ type: 'plan', planId: '2951', observed: '  x  ' }), {
    type: 'plan',
    planId: '2951',
    observed: 'x',
  });
  assert.deepEqual(normalizeDisposition({ type: 'plan', planId: '2951', observed: '   ' }), {
    type: 'plan',
    planId: '2951',
  });
  // A non-string from a hand-edited/corrupt sidecar must DEGRADE to "no pointer" (which warns),
  // never coerce to a truthy one — `String(false)` was the pointer "false", `String({})` was
  // "[object Object]", and either silently certified a latent deferral as observed.
  for (const bad of [false, true, 0, 1, 123, {}, { source: 'live' }, ['wave-B'], null])
    assert.deepEqual(
      normalizeDisposition({ type: 'plan', planId: '2951', observed: bad }),
      { type: 'plan', planId: '2951' },
      `observed:${JSON.stringify(bad)} must not survive as a pointer`,
    );
  // planId itself stays BARE — planIdInTree matches it as a plan-tree filename prefix, so a
  // bracketed id would classify every observed deferral 'dangling' and halt the land.
  assert.equal(
    normalizeDisposition({ type: 'plan', planId: '2951', observed: 'wave-B' }).planId,
    '2951',
  );
});

test('parseFindingsRecord: round-trips a keyed record; null on garbage/shape', () => {
  const rec = {
    sha: SHA,
    verdict: 'NITS',
    rounds: 1,
    findings: [{ ...F1, key: findingKey(F1.file, F1.line, F1.summary), disposition: null }],
  };
  assert.deepEqual(parseFindingsRecord(JSON.stringify(rec)), rec);
  assert.equal(parseFindingsRecord('not json'), null);
  assert.equal(parseFindingsRecord(JSON.stringify({ sha: SHA })), null); // no findings array
  assert.equal(parseFindingsRecord(''), null);
});

test('isMustFixFinding: UNVERIFIED fails closed while explicit weak/refuted verdicts do not', () => {
  const tags = {
    preExisting: false,
    preExistingWhy: 'inside the reviewed plus side',
    blocksLand: true,
    blocksLandWhy: 'wrong target-surface output',
  };
  assert.equal(isMustFixFinding({ ...tags, verdict: 'UNVERIFIED' }), true);
  assert.equal(isMustFixFinding({ ...tags, verdict: 'PLAUSIBLE' }), false);
  assert.equal(isMustFixFinding({ ...tags, verdict: 'REFUTED' }), false);
});

test('isMustFixFinding: plan 3623 item 2 — an unsettled verdict fails closed on the TAG axis too', () => {
  // The Luna-REFUTED-then-Sol-failed path: the finder's own advisory tags survive
  // classifyRound2 downgrading the verdict to UNVERIFIED, but no adjudicator ever confirmed
  // them — must-fix regardless of what the tags say.
  const advisoryTags = {
    preExisting: true,
    preExistingWhy: 'Luna judged this pre-existing before Sol failed to verify',
    blocksLand: false,
    blocksLandWhy: 'Luna judged this advisory before Sol failed to verify',
  };
  assert.equal(isMustFixFinding({ ...advisoryTags, verdict: 'UNVERIFIED' }), true);
  // Absent verdict + advisory tags: still must-fix — no settled judgment exists at all.
  assert.equal(isMustFixFinding({ ...advisoryTags }), true);
  // Unknown/garbage verdict string + advisory tags: same fail-closed treatment as absent.
  assert.equal(isMustFixFinding({ ...advisoryTags, verdict: 'SOMETHING_ELSE' }), true);
  // CONFIRMED is the one settled verdict the tag axis actually decides — unchanged: advisory
  // tags DO clear it.
  assert.equal(isMustFixFinding({ ...advisoryTags, verdict: 'CONFIRMED' }), false);
  // A legacy finding with no verdict AND no tags at all stays must-fix (unchanged: both the
  // unsettled-verdict fail-closed and the tag defaults — blocksLand:true, preExisting:false —
  // agree here).
  assert.equal(isMustFixFinding({}), true);
});

test('malformedFindingPathText: flattens control characters and caps the length', () => {
  assert.equal(malformedFindingPathText('  a\r\n\tb  '), 'a b');
  assert.equal(malformedFindingPathText(undefined), '');
  assert.equal(malformedFindingPathText(42), '');
  const long = malformedFindingPathText('x'.repeat(500));
  assert.equal(long.length, 120);
  assert.ok(long.endsWith('...'));
});

test('sameCommitSha: prefix match both ways, ≥7 floor, case-insensitive', () => {
  assert.equal(sameCommitSha(SHA, SHA), true);
  assert.equal(sameCommitSha(SHA.slice(0, 7), SHA), true); // short marker vs full HEAD
  assert.equal(sameCommitSha(SHA, SHA.slice(0, 7)), true); // and vice-versa
  assert.equal(sameCommitSha(SHA.toUpperCase(), SHA), true); // case-insensitive
  assert.equal(sameCommitSha('f00ba12' + SHA.slice(7), SHA), false); // different commit
  assert.equal(sameCommitSha('abc', SHA), false); // < 7 floor
  assert.equal(sameCommitSha('', SHA), false);
  assert.equal(sameCommitSha(null, SHA), false);
});

test('planIdInTree: basename-prefix match, ignores partial-id collisions', () => {
  const tree =
    'docs/superpowers/plans/in-progress/1205-Other-foo.md\ndocs/superpowers/plans/archive/77-Fix-bar.md';
  assert.equal(planIdInTree(tree, '1205'), true);
  assert.equal(planIdInTree(tree, '77'), true);
  assert.equal(planIdInTree(tree, '120'), false); // 120 must not match 1205-… (prefix is "1205-")
  assert.equal(planIdInTree(tree, '7'), false); // 7 must not match 77-…
  assert.equal(planIdInTree(tree, '9999'), false);
  assert.equal(planIdInTree('', '1205'), false);
  assert.equal(planIdInTree(tree, ''), false);
});

test('findingsSidecarPath: derives the .findings.json sibling of the session entry', () => {
  assert.equal(
    findingsSidecarPath('docs/handoff/sessions/2026-06-30-session-1.md'),
    'docs/handoff/sessions/2026-06-30-session-1.findings.json',
  );
});

test('classifyFinding: ok / open / dangling', () => {
  assert.equal(classifyFinding({ disposition: { type: 'fixed' } }), 'ok');
  assert.equal(
    classifyFinding({ disposition: { type: 'plan', planId: '1' } }, (id) => id === '1'),
    'ok',
  );
  assert.equal(classifyFinding({ disposition: null }), 'open');
  assert.equal(classifyFinding({ disposition: { type: 'wontfix' } }), 'open'); // no reason → malformed
  assert.equal(
    classifyFinding({ disposition: { type: 'plan', planId: '9' } }, () => false),
    'dangling',
  );
  assert.equal(classifyFinding({ disposition: { type: 'plan', planId: '9' } }), 'dangling'); // default fail-closed
});

test('plan 642: pickSessionFile drops handoff/sessions/archive/ even when it sorts last lexically', () => {
  // git grep returns paths sorted; archive/… sorts AFTER 2026-* → it was hits[last].
  const out = [
    'HEAD:handoff/sessions/2026-06-15-session-555.md',
    'HEAD:handoff/sessions/archive/handoff-pre-205-history.md',
  ].join('\n');
  assert.equal(pickSessionFile(out, LEGACY_PATHS), 'handoff/sessions/2026-06-15-session-555.md');
});

test('plan 642: pickSessionFile returns null when the ONLY hit is the archive', () => {
  assert.equal(
    pickSessionFile('HEAD:handoff/sessions/archive/handoff-pre-205-history.md', LEGACY_PATHS),
    null,
  );
  assert.equal(pickSessionFile('', LEGACY_PATHS), null);
  assert.equal(pickSessionFile(null, LEGACY_PATHS), null);
});

test('plan 642: pickSessionFile picks the most-recent entry by DATE prefix (multi-session plan)', () => {
  const out = [
    'HEAD:handoff/sessions/2026-06-14-session-540.md',
    'HEAD:handoff/sessions/2026-06-16-session-560.md',
    'HEAD:handoff/sessions/2026-06-15-session-555.md',
  ].join('\n');
  assert.equal(pickSessionFile(out, LEGACY_PATHS), 'handoff/sessions/2026-06-16-session-560.md');
});

test('plan 642: pickSessionFile breaks a same-day tie by NUMERIC session number (not lexical)', () => {
  // lexical-last would pick session-9 (since "9" > "100"); numeric must pick session-100.
  const out = [
    'HEAD:handoff/sessions/2026-06-15-session-9.md',
    'HEAD:handoff/sessions/2026-06-15-session-100.md',
  ].join('\n');
  assert.equal(pickSessionFile(out, LEGACY_PATHS), 'handoff/sessions/2026-06-15-session-100.md');
});

test('plan 642: pickSessionFile strips the HEAD: prefix and ignores blank lines', () => {
  assert.equal(
    pickSessionFile('\nHEAD:handoff/sessions/2026-06-15-session-569.md\n', LEGACY_PATHS),
    'handoff/sessions/2026-06-15-session-569.md',
  );
});

test('plan 642: isArchiveSessionPath backs the flipSessionCompleted write guard', () => {
  // The close-out write guard throws iff this predicate is true.
  assert.equal(
    isArchiveSessionPath('handoff/sessions/archive/handoff-pre-205-history.md', LEGACY_PATHS),
    true,
  );
  assert.equal(
    isArchiveSessionPath('HEAD:handoff/sessions/archive/anything.md', LEGACY_PATHS),
    true,
  );
  assert.equal(
    isArchiveSessionPath('handoff/sessions/2026-06-15-session-569.md', LEGACY_PATHS),
    false,
  );
  assert.equal(isArchiveSessionPath('handoff.md', LEGACY_PATHS), false);
  assert.equal(isArchiveSessionPath('', LEGACY_PATHS), false);
  assert.equal(isArchiveSessionPath(null, LEGACY_PATHS), false);
});

test('plan 857: isArchiveSessionPath + pickSessionFile honour injected docs/handoff paths', () => {
  const paths = derivePaths('docs/handoff');
  assert.equal(
    isArchiveSessionPath('docs/handoff/sessions/archive/handoff-pre-205-history.md', paths),
    true,
  );
  assert.equal(
    isArchiveSessionPath('docs/handoff/sessions/2026-06-20-session-848.md', paths),
    false,
  );
  const out =
    'HEAD:docs/handoff/sessions/2026-06-20-session-848.md\n' +
    'HEAD:docs/handoff/sessions/archive/handoff-pre-205-history.md';
  assert.equal(pickSessionFile(out, paths), 'docs/handoff/sessions/2026-06-20-session-848.md');
});

test('plan 2838: sessionEntryPathspec restricts the grep to *.md and still excludes the archive', () => {
  assert.deepEqual(sessionEntryPathspec(P2838), [`${SD}/*.md`, `:(exclude)${SD}/archive/`]);
});

test('plan 2838: sessionEntryAnchor is LINE-anchored, closes the backtick, and escapes the slug', () => {
  const rx = new RegExp(sessionEntryAnchor('2838-FABLE-Coord-x'));
  assert.ok(sessionEntryAnchor('x').startsWith(SESSION_BRANCH_LINE_PATTERN));
  assert.ok(rx.test('**Branch:** `worktree-2838-FABLE-Coord-x` · worktree `.claude/worktrees/x`'));
  // the real non-canonical committed form (session 2141) still anchors — the slug may sit
  // anywhere on the Branch line, not only immediately after the label
  assert.ok(
    rx.test('**Branch:** resuming in existing worktree `worktree-2838-FABLE-Coord-x` at C:'),
  );
  // the trailing backtick stops `worktree-<slug>-extra` from anchoring
  assert.ok(!rx.test('**Branch:** `worktree-2838-FABLE-Coord-x-extra`'));
  // LINE anchoring stops prose elsewhere in a sibling entry from counting as ownership
  assert.ok(!rx.test('we quoted **Branch:** `worktree-2838-FABLE-Coord-x` from the sibling'));
  // a `.` in a slug is escaped, not treated as "any character"
  assert.ok(!new RegExp(sessionEntryAnchor('a.c')).test('**Branch:** `worktree-abc`'));
});

test('plan 2838: resolveSessionEntry — the incident shape resolves to the OWNER, not the sibling', () => {
  const corpus = {
    // the older session that actually owns the slug
    [`${SD}/2026-08-04-session-2697.md`]: entry('2808-Pipe-stage7-consensus'),
    // a NEWER sibling whose entry and sidecar both merely QUOTE it
    [`${SD}/2026-08-04-session-2698.md`]: entry('2816-Coord-worktree-lock'),
    [`${SD}/2026-08-04-session-2698.findings.json`]:
      '{"findings":[{"summary":"seen alongside 2808-Pipe-stage7-consensus"}]}',
  };
  const r = resolveSessionEntry(fakeGrep(corpus), '2808-Pipe-stage7-consensus', P2838);
  assert.equal(r.sf, `${SD}/2026-08-04-session-2697.md`);
  assert.equal(r.anchored, true);
  assert.equal(r.ambiguous, false);
});

test('plan 2838: resolveSessionEntry — a re-pickup (many anchored entries) still resolves most-recent, never ambiguous', () => {
  // Deliberate: an anchored hit is a session ASSERTING ownership, and a slug maps to exactly one
  // plan — so N of them is a legitimate multi-session plan (K=3 retry queue / re-pickup), which is
  // precisely what plan 642's most-recent-wins tiebreak exists to serve. Refusing here would wedge
  // every re-pickup land.
  const corpus = {
    [`${SD}/2026-08-01-session-9.md`]: entry('700-Plan-worked-twice'),
    [`${SD}/2026-08-04-session-100.md`]: entry('700-Plan-worked-twice'),
  };
  const r = resolveSessionEntry(fakeGrep(corpus), '700-Plan-worked-twice', P2838);
  assert.equal(r.sf, `${SD}/2026-08-04-session-100.md`);
  assert.equal(r.ambiguous, false);
  assert.equal(r.candidates.length, 2);
});

// ── plan 4021: an adopting session's marker-less claim entry must not shadow the older marker ──
// resolveSessionEntry keeps returning the NEWEST owned entry (it is the write target); the READ of
// one marker family falls back to the newest OLDER owned entry that carries a marker of THAT family.
const W4021 = 'adopt-plan-4021';
const S_OLD = `${SD}/2026-09-14-session-4085.md`;
const S_MID = `${SD}/2026-09-14-session-4090.md`;
const S_NEW = `${SD}/2026-09-14-session-4095.md`;
const REVIEW_LINE = `Review: BUGS-FOUND:sonnet-review f=27 v=12 adj=1 @ ${SHA} patch-id:${PID}`;
const WIKI_LINE = `Wiki: WROTE:wiki/foo.md @ ${SHA}`;
const readAll = (corpus) => (p) => (p in corpus ? [corpus[p]] : []);

// ── plan 4021 review round 2 ─────────────────────────────────────────────────────────────────
// Cluster A: an unreadable or contested anchored candidate must REACH the picker as an explicit
// state, so its halt rules fire; the resolver's WRITE target (`sf`) is unchanged.
const chainFor = (corpus, throwFor = []) =>
  resolveSessionChainOverRefs({
    refs: ['HEAD'],
    slug: W4021,
    paths: P2838,
    tool: 'test',
    report: () => {},
    grepFor: () => fakeGrep(corpus),
    readEntryFor: () => (p) => {
      if (throwFor.includes(p)) throw new Error(`EIO ${p}`);
      return corpus[p];
    },
  });

test('plan 4021 r2 1b7464/4dbea7/a50dd4: originFirstCandidates skips only a genuine absence; strict mode throws on any other read failure', () => {
  const fail = (message, code) => () => {
    throw Object.assign(new Error(message), code ? { code } : {});
  };
  const ok = (t) => () => t;
  const absent = [
    fail("Command failed: git show\nfatal: path 'x.md' does not exist in 'origin/master'"),
    fail("fatal: path 'x.md' exists on disk, but not in 'origin/master'"),
    fail("fatal: invalid object name 'origin/master'."),
  ];
  assert.deepEqual(originFirstCandidates(ok('o'), ok('w'), { strict: true }), ['o', 'w']);
  // review round 3: a working-tree ENOENT is absence only when the lstat probe finds nothing too
  const nothingThere = fail('lstat', 'ENOENT');
  for (const show of absent)
    assert.deepEqual(
      originFirstCandidates(show, fail('nope', 'ENOENT'), {
        strict: true,
        probeTree: nothingThere,
      }),
      [],
    );
  assert.throws(
    () => originFirstCandidates(fail('fatal: unable to read abc123'), ok('w'), { strict: true }),
    /unable to read/,
  );
  assert.throws(
    () =>
      originFirstCandidates(ok('o'), fail('EISDIR: illegal operation', 'EISDIR'), { strict: true }),
    /EISDIR/,
  );
  // non-strict keeps the historical swallow-everything contract for advisory readers
  assert.deepEqual(originFirstCandidates(fail('fatal: unable to read'), fail('x', 'EACCES')), []);
});

// Cluster D: an explicit `**Branch:** none` is NOT an ownerless legacy entry.

// Cluster E: one marker grammar for recognising and stripping a line.

// Cluster C: a re-pin moves only the sha + patch-id and keeps every trailing token.

// ── plan 4021 review round 3: ONE strict read classification ─────────────────────────────────
// A read error is never absence. Absence is only git saying the path/ref does not exist, or the
// filesystem saying ENOENT while an lstat of the path ALSO finds nothing. Every platform-specific
// errno below is injected as a parameter, never coaxed out of the host filesystem.
const errOf = (message, extra = {}) => Object.assign(new Error(message), extra);
const throwing = (e) => () => {
  throw e;
};

test('plan 4021 r3 4fcf38/2a36b2: a working-tree ENOENT is absence ONLY when lstat also finds nothing (dangling link and ENOTDIR halt)', () => {
  const absentShow = throwing(errOf("fatal: path 'x.md' does not exist in 'origin/master'"));
  const enoent = throwing(errOf('ENOENT: no such file or directory', { code: 'ENOENT' }));
  const nothingThere = throwing(errOf('lstat', { code: 'ENOENT' }));
  const linkThere = () => ({ isSymbolicLink: () => true });
  const strict = (readTree, probeTree) =>
    originFirstCandidates(absentShow, readTree, { strict: true, probeTree });
  assert.deepEqual(strict(enoent, nothingThere), [], 'nothing at the path: genuine absence');
  assert.throws(() => strict(enoent, linkThere), /ENOENT/, 'a dangling symlink is not absence');
  assert.throws(
    () => strict(enoent, undefined),
    /ENOENT/,
    'an unprobed ENOENT cannot prove absence',
  );
  assert.throws(
    () => strict(throwing(errOf('ENOTDIR: not a directory', { code: 'ENOTDIR' })), nothingThere),
    /ENOTDIR/,
  );
  assert.equal(
    isFsPathAbsentError(errOf('x', { code: 'ENOENT' }), throwing(errOf('l', { code: 'EACCES' }))),
    false,
    "the probe's own non-ENOENT failure is 'could not find out'",
  );
});

test('plan 4021 r3 3f6485/5ffd98/41f896: one git classifier — show and grep absence vs a real error', () => {
  for (const msg of [
    "fatal: path 'a.md' does not exist in 'HEAD'",
    "fatal: invalid object name 'origin/master'.",
    'fatal: unable to resolve revision: origin/master',
  ])
    assert.equal(isGitPathAbsentError(errOf(msg)), true, msg);
  assert.equal(
    isGitPathAbsentError(
      errOf('Command failed', { stderr: 'fatal: unable to resolve revision: x' }),
    ),
    true,
  );
  assert.equal(isGitPathAbsentError(errOf('fatal: unable to read tree (371ef13d)')), false);
  const grepErr = (status, stderr, stdout = '') =>
    errOf('Command failed', { status, stderr, stdout });
  assert.equal(gitGrepNoMatch(grepErr(1, '')), true, 'exit 1 with no output is no match');
  assert.equal(
    gitGrepNoMatch(grepErr(128, 'fatal: unable to resolve revision: origin/master')),
    true,
  );
  assert.equal(gitGrepNoMatch(grepErr(128, 'fatal: unable to read tree (371ef13d)')), false);
  assert.equal(gitGrepNoMatch(grepErr(1, 'fatal: something else')), false);
  assert.equal(gitGrepNoMatch(errOf('spawn git ENOENT', { code: 'ENOENT' })), false);
});

test('plan 4021 r3 5ffd98/41f896: a lookup ERROR on a ref halts the chain with a named reason, never "no hit" then a fall-through', () => {
  const head = { [S_OLD]: entry(W4021, `${REVIEW_LINE}\n`) };
  const reports = [];
  const chain = resolveSessionChainOverRefs({
    refs: ['origin/master', 'HEAD'],
    slug: W4021,
    paths: P2838,
    tool: 'test',
    report: (m) => reports.push(m),
    grepFor: (ref) =>
      ref === 'origin/master'
        ? throwing(errOf('fatal: unable to read tree (371ef13d)'))
        : fakeGrep(head),
    readEntryFor: () => (p) => head[p],
  });
  assert.equal(chain, null);
  assert.equal(reports.length, 1);
  assert.match(reports[0], /origin\/master/);
  assert.match(reports[0], /unable to read tree/);
});

test('plan 2838: resolveSessionEntry — a LEGACY entry (no Branch line) still resolves via the fallback', () => {
  // ~95 of 2296 live entries predate the Branch line; dropping the substring fallback would
  // strand every one of them.
  const corpus = { [`${SD}/2026-01-02-session-11.md`]: '# session\n\nclaim: 300-Old-plan\n' };
  const r = resolveSessionEntry(fakeGrep(corpus), '300-Old-plan', P2838);
  assert.equal(r.sf, `${SD}/2026-01-02-session-11.md`);
  assert.equal(r.anchored, false);
  assert.equal(r.ambiguous, false);
});

test('plan 2838: resolveSessionEntry — a mention inside ANOTHER session’s owned entry resolves to nothing', () => {
  // The entry carries a Branch line, and the anchored pass already proved it does not name us —
  // so it demonstrably belongs to someone else. Better no entry (the caller refuses) than theirs.
  const corpus = {
    [`${SD}/2026-08-04-session-2698.md`]: entry(
      '2816-Coord-worktree-lock',
      'ran beside 2808-Pipe\n',
    ),
  };
  const r = resolveSessionEntry(fakeGrep(corpus), '2808-Pipe', P2838);
  assert.equal(r.sf, null);
  assert.equal(r.ambiguous, false);
});

test('plan 2838: resolveSessionEntry — >1 un-anchorable legacy match is AMBIGUOUS, never a silent tiebreak', () => {
  const corpus = {
    [`${SD}/2026-01-02-session-11.md`]: '# session\n\nclaim: 300-Old-plan\n',
    [`${SD}/2026-01-03-session-12.md`]: '# session\n\nalso mentions 300-Old-plan\n',
  };
  const r = resolveSessionEntry(fakeGrep(corpus), '300-Old-plan', P2838);
  assert.equal(r.sf, null, 'refuses instead of picking session 12');
  assert.equal(r.ambiguous, true);
  assert.deepEqual(r.candidates, [
    `${SD}/2026-01-02-session-11.md`,
    `${SD}/2026-01-03-session-12.md`,
  ]);
  const msg = ambiguousSessionEntryMessage('record-review', '300-Old-plan', r.candidates);
  for (const c of r.candidates) assert.ok(msg.includes(c), `names candidate ${c}`);
  assert.match(msg, /AMBIGUOUS/);
});

test('plan 2838: resolveSessionEntry — no hit and no slug both resolve to nothing', () => {
  assert.equal(resolveSessionEntry(fakeGrep({}), 'nope', P2838).sf, null);
  assert.equal(resolveSessionEntry(fakeGrep({}), '', P2838).sf, null);
});

test('plan 2838: rankSessionFiles orders oldest-first and pickSessionFile is its most-recent tip', () => {
  const out =
    `HEAD:${SD}/2026-06-15-session-100.md\n` +
    `HEAD:${SD}/2026-06-15-session-9.md\n` +
    `HEAD:${SD}/2026-06-14-session-999.md`;
  assert.deepEqual(rankSessionFiles(out, P2838), [
    `${SD}/2026-06-14-session-999.md`,
    `${SD}/2026-06-15-session-9.md`,
    `${SD}/2026-06-15-session-100.md`,
  ]);
  assert.equal(pickSessionFile(out, P2838), `${SD}/2026-06-15-session-100.md`);
});

test('plan 2838: sessionEntryOwnerSlug — worktree slug, explicit none, and legacy all read distinctly', () => {
  assert.equal(sessionEntryOwnerSlug(entry('700-Plan')), '700-Plan');
  // the non-canonical committed form still yields the owner
  assert.equal(
    sessionEntryOwnerSlug(
      '# s\n\n**Branch:** resuming in existing worktree `worktree-2141-X` at C:\n',
    ),
    '2141-X',
  );
  // a Branch line that declares NO worktree is not a conflict, but is not legacy either
  assert.equal(
    sessionEntryOwnerSlug('# s\n\n**Branch:** none — wiki-only, worktree-exempt.\n'),
    '',
  );
  // no Branch line at all → unknown
  assert.equal(sessionEntryOwnerSlug('# s\n\nclaim: 300-Old-plan\n'), null);
  assert.equal(sessionEntryOwnerSlug(''), null);
});

test('plan 2838: assertSessionEntryOwner refuses an entry whose Branch line names another session', () => {
  // review 2838 [5]/[15]/[18]: the last line of defence, and the ONLY one that bites the legacy
  // sidecar population (all 1093 committed sidecars are unowned, but their entries are not).
  const corpus = { [`${SD}/2026-08-04-session-2698.md`]: entry('2816-Coord-lock') };
  const resolved = {
    sf: `${SD}/2026-08-04-session-2698.md`,
    candidates: [],
    anchored: false,
    ambiguous: false,
    ownerConflict: null,
  };
  const bad = assertSessionEntryOwner(resolved, '2808-Pipe', fakeRead(corpus));
  assert.equal(bad.sf, null, 'refuses rather than returning the stranger’s entry');
  assert.deepEqual(bad.ownerConflict, {
    path: `${SD}/2026-08-04-session-2698.md`,
    owner: '2816-Coord-lock',
  });
  const msg = sessionEntryOwnerMessage('record-review', '2808-Pipe', bad.ownerConflict);
  assert.match(msg, /REFUSED/);
  assert.match(msg, /2816-Coord-lock/);
  // my OWN entry passes through untouched
  assert.equal(
    assertSessionEntryOwner(resolved, '2816-Coord-lock', fakeRead(corpus)).sf,
    resolved.sf,
  );
  // a legacy entry (no Branch line) cannot be judged → passes through
  const legacy = { ...resolved, sf: `${SD}/2026-01-02-session-11.md` };
  const lc = { [`${SD}/2026-01-02-session-11.md`]: '# s\n\nclaim: 300-Old\n' };
  assert.equal(assertSessionEntryOwner(legacy, '300-Old', fakeRead(lc)).sf, legacy.sf);
  // an unreadable entry cannot be judged either → passes through, caller's own gates still apply
  assert.equal(assertSessionEntryOwner(legacy, '300-Old', fakeRead({})).sf, legacy.sf);
  // no resolution / no reader → identity
  assert.equal(assertSessionEntryOwner({ sf: null }, 'x', fakeRead({})).sf, null);
});

test('plan 2838 re-review [0]/[1]: a `**Branch:** none` line’s prose worktree mention is NOT ownership', () => {
  // Both of these are REAL committed entries. Reading their historical worktree mention as
  // ownership would let a live branch of that name resolve onto a worktree-exempt session’s
  // entry — the same hijack, re-introduced by the very relaxation that fixed the 2141 form.
  const noneWithMention =
    '# s\n\n**Branch:** none — **no worktree** (operator-action plan). One throwaway worktree ' +
    '`worktree-562-runbook-no-cf-hub` was cut + landed + torn down.\n';
  const noneYet =
    '# s\n\n**Branch:** (none yet — a `worktree-skane-hero-photos` is created later).\n';
  assert.equal(sessionEntryOwnerSlug(noneWithMention), '');
  assert.equal(sessionEntryOwnerSlug(noneYet), '');
  // …while a genuine owner, canonical or not, still reads as ownership
  assert.equal(sessionEntryOwnerSlug(entry('562-runbook-no-cf-hub')), '562-runbook-no-cf-hub');

  // and end-to-end through the resolver: the grep alone WOULD match (it is only a prefilter),
  // so this is exactly the case the readEntry verification exists to catch.
  const corpus = { [`${SD}/2026-06-07-session-363.md`]: noneWithMention };
  const g = fakeGrep(corpus);
  assert.ok(
    g(sessionEntryAnchor('562-runbook-no-cf-hub'), [`${SD}/*.md`], 'regex'),
    'precondition: the anchored grep DOES hit — the parser is what refuses',
  );
  const r = resolveSessionEntry(g, '562-runbook-no-cf-hub', P2838, fakeRead(corpus));
  assert.equal(r.sf, null, 'verified against the file, the entry declares no worktree');
});

test('plan 2743 normalizeMarkerPatchId: accepts a hex digest and the literal "empty"; refuses anything else', () => {
  assert.equal(normalizeMarkerPatchId(PID), PID);
  assert.equal(normalizeMarkerPatchId(PID.toUpperCase()), PID, 'normalized to lower case');
  // rangePatchId returns the literal 'empty' for an empty diff — two empty ranges must compare
  // equal, so the token vocabulary has to carry it.
  assert.equal(normalizeMarkerPatchId('empty'), 'empty');
  for (const bad of [null, undefined, '', 'zzzz', 'abc', 'a1b2 c3', `a@${PID}`, `${PID}\nx`])
    assert.equal(normalizeMarkerPatchId(bad), null, `refuses ${JSON.stringify(bad)}`);
});

test('plan 2743 parseMarkerAny: a legacy sha-only marker parses with patchId null (no backfill, still readable)', () => {
  assert.equal(parseMarkerAny(REV, `Review: PASS @ ${SHA}\n`).patchId, null);
  assert.equal(parseMarkerAny(REV, `Review: PASS:substitute @ ${SHA}\n`).patchId, null);
});

test('plan 3295 markerIdentityMatch: the seed-only fallback is REVIEW-only, tried lazily only after sha AND patch-id both fail', () => {
  const REBASED = 'deadbeef00112233445566778899aabbccddeeff';
  // sha matches ⇒ 'sha', seedOnlyDelta never even consulted (would throw if called)
  const boom = () => {
    throw new Error('must not be called — the sha fast path already matched');
  };
  assert.equal(markerIdentityMatch(SHA, PID, SHA, PID, boom), 'sha');
  // patch-id matches ⇒ 'patch-id', seedOnlyDelta still never consulted
  assert.equal(markerIdentityMatch(SHA, PID, REBASED, PID, boom), 'patch-id');
  // both fail, seedOnlyDelta says yes ⇒ 'seed-only'
  let calls = 0;
  const yes = (recordedSha, currentSha) => {
    calls += 1;
    assert.equal(recordedSha, SHA);
    assert.equal(currentSha, REBASED);
    return true;
  };
  assert.equal(markerIdentityMatch(SHA, PID, REBASED, PID2, yes), 'seed-only');
  assert.equal(calls, 1, 'called exactly once — lazily, only after sha+patch-id both failed');
  // both fail, seedOnlyDelta says no ⇒ stale, exactly as before plan 3295
  assert.equal(
    markerIdentityMatch(SHA, PID, REBASED, PID2, () => false),
    null,
  );
  // no recordedSha ⇒ never consulted (nothing to diff FROM)
  assert.equal(markerIdentityMatch(null, null, REBASED, null, boom), null);
  // omitted (as every wiki/conclusion call site leaves it) ⇒ byte-identical to pre-3295 behavior
  assert.equal(markerIdentityMatch(SHA, PID, REBASED, PID2), null);
  // a plain boolean value (not a function) works too, same contract as headPatchId
  assert.equal(markerIdentityMatch(SHA, PID, REBASED, PID2, true), 'seed-only');
  assert.equal(markerIdentityMatch(SHA, PID, REBASED, PID2, false), null);
});

// plan 4338 R3 / acceptance 5: a catch-up whose range patch-ids differ only because master moved
// lines next to the branch's hunks keeps the marker (re-pin, slot kept); anything not PROVEN a clean
// catch-up is still rework (the plan-2517 release).

test('REVIEW_METHODS / REVIEW_FANOUT_METHODS: the fixed vocabularies', () => {
  assert.deepEqual(REVIEW_METHODS, [
    'claude-review',
    'code-review',
    'gpt-review',
    'substitute',
    'self-read',
  ]);
  assert.deepEqual(REVIEW_FANOUT_METHODS, ['claude-review', 'code-review', 'gpt-review']);
});

test('keyless finding identity is normalized (trimmed, numeric line) before key derivation', () => {
  const raw = { file: ` ${F1.file} `, line: String(F1.line), summary: ` ${F1.summary} ` };
  const parsed = parseFindingsRecord(
    JSON.stringify({ sha: SHA, verdict: 'NITS', findings: [raw] }),
  );

  assert.equal(parsed.findings[0].key, findingKey(F1.file, F1.line, F1.summary));
});

test('plan 642: a non-numbered session file (drain orchestrate meta-log) never out-ranks a real numbered per-plan entry on the same date', () => {
  // -session-drain-orchestrate has no numeric session → sess=0 by design, so flipping
  // that SHARED meta-log (it mentions many slugs) can never win over the plan's own entry.
  const out = [
    'HEAD:handoff/sessions/2026-06-15-session-9.md',
    'HEAD:handoff/sessions/2026-06-15-session-drain-orchestrate.md',
  ].join('\n');
  assert.equal(pickSessionFile(out, LEGACY_PATHS), 'handoff/sessions/2026-06-15-session-9.md');
  // a numbered drain entry (601drain → 601) IS a real per-plan entry and resolves normally.
  assert.equal(
    pickSessionFile('HEAD:handoff/sessions/2026-06-15-session-601drain.md', LEGACY_PATHS),
    'handoff/sessions/2026-06-15-session-601drain.md',
  );
});

test('plan 2838: a .findings.json sidecar is never a session ENTRY — not even as the newest hit', () => {
  assert.equal(isSessionEntryPath(`${SD}/2026-08-04-session-2697.md`), true);
  assert.equal(isSessionEntryPath(`${SD}/2026-08-04-session-2698.findings.json`), false);
  // The incident's exact grep output: the sibling's sidecar sorts NEWER (2698 > 2697) and would
  // have won the tiebreak. pickSessionFile must still return the older session's own entry.
  const out =
    `HEAD:${SD}/2026-08-04-session-2697.md\n` + `HEAD:${SD}/2026-08-04-session-2698.findings.json`;
  assert.equal(pickSessionFile(out, P2838), `${SD}/2026-08-04-session-2697.md`);
  // and a sidecar-ONLY match resolves to nothing rather than to the sidecar
  assert.equal(pickSessionFile(`HEAD:${SD}/2026-08-04-session-2698.findings.json`, P2838), null);
});

test('plan 2838: the entry predicate requires the DATED session-entry shape, not just .md', () => {
  // review 2838 [1]/[8]/[14]/[16]: README.md is the one live non-entry .md in the sessions dir,
  // and a bare `.md` suffix would keep admitting it (plus any future note landing beside them).
  assert.equal(isSessionEntryPath(`${SD}/2026-08-04-session-2697.md`), true);
  assert.equal(isSessionEntryPath(`${SD}/2026-08-04-session-601drain.md`), true);
  assert.equal(isSessionEntryPath(`${SD}/README.md`), false);
  assert.equal(isSessionEntryPath(`${SD}/notes.md`), false);
  assert.equal(pickSessionFile(`HEAD:${SD}/README.md`, P2838), null);
});

test('plan 2838: an entry declaring ANY Branch form is not claimable as a legacy mention', () => {
  // review 2838 [17]: `**Branch:** none — …` is a real committed form. Treating it as "legacy,
  // therefore claimable" would let a prose mention hijack that session's entry.
  const corpus = {
    [`${SD}/2026-08-04-session-50.md`]:
      '# s50\n\n**Branch:** none — wiki-only session.\nran beside 400-Other-plan\n',
  };
  const r = resolveSessionEntry(fakeGrep(corpus), '400-Other-plan', P2838);
  assert.equal(r.sf, null);
  assert.equal(r.ambiguous, false);
});

test('plan 2844 Task 2: the entry predicate is narrowed back to the dated-only shape — a --date-malformed name is no longer admitted', () => {
  // The fork the 2838 re-review [21] comment used to document is CLOSED: plan 2844 Task 1
  // now REFUSES a malformed --date at both claim-plan call sites before any session-entry
  // filename is ever built, so `20260804-session-7.md` can no longer be a REAL entry — the
  // `-session-` alternative that used to admit it had no remaining real entry to protect,
  // only a widened surface whose date-prefix `rankSessionFiles` sort key falls back to '' and
  // sorts oldest (exactly the bug class this narrowing closes).
  assert.equal(isSessionEntryPath(`${SD}/20260804-session-7.md`), false);
  assert.equal(
    isSessionEntryPath(`${SD}/2026-08-04-session-7.md`),
    true,
    'the dated shape is still admitted',
  );
  assert.equal(isSessionEntryPath(`${SD}/README.md`), false);
  // …and the resolver, which filters candidates through this same predicate, can no longer
  // resolve onto a non-ISO-shaped name at all.
  const corpus = { [`${SD}/20260804-session-7.md`]: entry('900-Odd-date') };
  const r = resolveSessionEntry(fakeGrep(corpus), '900-Odd-date', P2838, fakeRead(corpus));
  assert.equal(r.sf, null, 'the non-ISO-shaped file is no longer resolvable as a session entry');
});

test('plan 4415 markerIdentityMatch: the delta-carry arm is the 6th argument, tried last and lazily', () => {
  const REBASED = 'deadbeef00112233445566778899aabbccddeeff';
  const boom = () => {
    throw new Error('must not be called — an earlier arm already matched');
  };
  assert.equal(markerIdentityMatch(SHA, PID, SHA, PID, null, boom), 'sha');
  assert.equal(markerIdentityMatch(SHA, PID, REBASED, PID, null, boom), 'patch-id');
  assert.equal(
    markerIdentityMatch(SHA, PID, REBASED, PID2, () => true, boom),
    'seed-only',
  );
  let calls = 0;
  const yes = (recordedSha, currentSha) => {
    calls += 1;
    assert.equal(recordedSha, SHA);
    assert.equal(currentSha, REBASED);
    return true;
  };
  assert.equal(markerIdentityMatch(SHA, PID, REBASED, PID2, null, yes), 'delta-carry');
  assert.equal(calls, 1);
  assert.equal(
    markerIdentityMatch(SHA, PID, REBASED, PID2, null, () => false),
    null,
  );
  assert.equal(markerIdentityMatch(SHA, PID, REBASED, PID2, null, false), null);
  assert.equal(markerIdentityMatch(SHA, PID, REBASED, PID2, null, true), 'delta-carry');
  // absent carry stays null; no recorded sha means nothing to diff from
  assert.equal(markerIdentityMatch(SHA, PID, REBASED, PID2), null);
  assert.equal(markerIdentityMatch(null, null, REBASED, null, null, boom), null);
});

// ── plan 5364 finding 4: the review-engine table ─────────────────────────────────────────────
test('plan 5364: REVIEW_FANOUT_METHODS is derived from REVIEW_ENGINES and every engine is a method', () => {
  assert.deepEqual(
    REVIEW_FANOUT_METHODS,
    REVIEW_ENGINES.filter((e) => e.fanOut).map((e) => e.name),
  );
  for (const e of REVIEW_ENGINES) assert.ok(REVIEW_METHODS.includes(e.name), e.name);
});

test('plan 5364: REVIEW_METHODS is the engine names plus exactly the two provenance tiers', () => {
  const tiers = ['substitute', 'self-read'];
  const engineNames = REVIEW_ENGINES.map((e) => e.name);
  assert.deepEqual(
    REVIEW_METHODS.filter((m) => !tiers.includes(m)),
    engineNames,
  );
  assert.deepEqual(REVIEW_METHODS, [...engineNames, ...tiers]);
});

test('plan 5364: CLI-basename and Workflow-name launches are separate lookups', () => {
  assert.equal(reviewEngineByCliBasename('gpt-review.mjs')?.name, 'gpt-review');
  assert.equal(reviewEngineByCliBasename('claude-review'), null);
  assert.equal(reviewEngineByWorkflowName('claude-review')?.name, 'claude-review');
  // plan 6059: the ONE legacy alias table reads the old name as the current engine.
  assert.equal(reviewEngineByWorkflowName('sonnet-review')?.name, 'claude-review');
  assert.equal(reviewEngineByName('sonnet-review')?.name, 'claude-review');
  assert.equal(canonicalReviewLane('sonnet-review'), 'claude-review');
  assert.equal(canonicalReviewLane('claude-review'), 'claude-review');
  assert.equal(canonicalReviewLane('gpt-review'), 'gpt-review');
  assert.deepEqual(REVIEW_LANE_ALIASES, { 'sonnet-review': 'claude-review' });
  assert.equal(reviewEngineByWorkflowName('code-review')?.name, 'code-review');
  assert.equal(reviewEngineByWorkflowName('gpt-review'), null);
  assert.equal(reviewEngineByName('gpt-review')?.cli, 'gpt-review.mjs');
  assert.equal(reviewEngineByName('nope'), null);
});

test('plan 5364: inferReviewEngineFromStats recognises each engine and never guesses', () => {
  const stats = { finders: 3, verifierAgents: 2, escalated: 1 };
  assert.equal(inferReviewEngineFromStats({ stats, claudeArm: { status: 'ok' } }), 'gpt-review');
  assert.equal(
    inferReviewEngineFromStats({ stats, identity: { kind: 'copy-bundle' } }),
    'gpt-review',
  );
  assert.equal(inferReviewEngineFromStats({ findings: [], stats }), 'claude-review');
  assert.equal(inferReviewEngineFromStats(stats), 'claude-review');
  assert.equal(inferReviewEngineFromStats({ something: 'else' }), null);
  assert.equal(inferReviewEngineFromStats(null), null);
});

test('A4: only a complete plan decision clears a must-fix finding and its blocking verdict', () => {
  const planDecision = { planId: '7531', section: 'S1', quote: 'The step only reports.' };
  const finding = { ...F1, preExisting: false, blocksLand: true };
  const record = (decision) =>
    buildReviewRecord({
      planId: '7531',
      patchId: PID,
      method: { lane: 'gpt-review' },
      writer: { kind: 'runner' },
      findings: [{ ...finding, planDecision: decision }],
    });

  const tagged = record(planDecision);
  assert.equal(isMustFixFinding(tagged.findings[0]), false);
  assert.equal(tagged.verdict, 'NITS');
  for (const field of Object.keys(planDecision)) {
    const malformed = { ...planDecision, [field]: ' ' };
    assert.equal(isMustFixFinding({ ...finding, planDecision: malformed }), true, field);
    assert.equal(record(malformed).verdict, 'BUGS-FOUND', field);
  }
});
