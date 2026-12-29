// scripts/coord/stamp-plan-seedwrite.test.mjs — pure-logic coverage for the seed-write
// frontmatter mirror (plan 1005). Run: node --test scripts/coord/stamp-plan-seedwrite.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  main,
  seedWriteBool,
  upsertFrontmatterKey,
  seedWriteDrift,
  ACTIVE_STATUSES,
  ACTIVE_GLOBS,
} from './stamp-plan-seedwrite.mjs';

const fm = (body) => `---\nsummary: 'x'\n---\n\n# Title\n\n${body}\n`;

// --- ACTIVE_STATUSES (plan 1447: derived from build-index-lib's ALL_PLAN_FOLDERS,
// minus the two FROZEN folders — archive/parked) ------------------------------

test('ACTIVE_STATUSES now INCLUDES pending-approval (plan 1447 decision)', () => {
  // Previously hand-listed and pre-existingly missing pending-approval/ — a spec-pass
  // banner correction while a mint rested there would not re-sync the mirror until the
  // plan routed out. plan 1447 derives ACTIVE_STATUSES as "every folder minus the frozen
  // ones", which now includes pending-approval — the mirror re-syncs wherever the plan
  // is alive.
  assert.ok(ACTIVE_STATUSES.includes('pending-approval'));
});

test('ACTIVE_STATUSES excludes ONLY the two frozen folders (archive, parked)', () => {
  assert.equal(ACTIVE_STATUSES.includes('archive'), false);
  assert.equal(ACTIVE_STATUSES.includes('parked'), false);
  const expected = [
    'in-progress',
    'ready',
    'pending-approval',
    // plan 9197 D5: a draft is alive, so its seedWrite mirror stays in sync too. Claims,
    // the spec pass and the drains leave the folder out on their own.
    'drafts',
    'waiting-blocked',
    'waiting-operator',
    // plan 2034: the batched operator-grilling lane is an ACTIVE status — a plan parked
    // there is alive and still needs its seedWrite frontmatter mirror kept in sync, the
    // same as any other waiting lane. Only archive/ and parked/ are frozen.
    'waiting-grill',
    'waiting-date',
    'waiting-trip',
  ];
  for (const s of expected) {
    assert.ok(ACTIVE_STATUSES.includes(s), `missing ${s}`);
  }
  assert.deepEqual([...ACTIVE_STATUSES].sort(), [...expected].sort());
  assert.equal(ACTIVE_STATUSES.length, 9);
});

test('a pending-approval plan mirror re-syncs: its git ls-files glob is present (plan 1447)', () => {
  // trackedActivePlans() lists files via `git ls-files ...ACTIVE_GLOBS`, so a
  // pending-approval/*.md plan is only re-scanned (and its seedWrite mirror re-synced on a
  // drifted/missing check) when its glob is actually in the scanned set. Proves the wiring
  // end-to-end without needing a real git checkout for the impure git ls-files call.
  assert.ok(ACTIVE_GLOBS.includes('docs/superpowers/plans/pending-approval/*.md'));
});

test('a drafts plan mirror re-syncs: its git ls-files glob is present (plan 9197 D5)', () => {
  assert.ok(ACTIVE_GLOBS.includes('docs/superpowers/plans/drafts/*.md'));
});

test('seedWriteBool — explicit SEED-WRITE: YES banner → true', () => {
  assert.equal(seedWriteBool(fm('> 🟥 **SEED-WRITE: YES** — mutates seed.')), true);
});

test('seedWriteBool — SEED-WRITE: no banner → false', () => {
  assert.equal(seedWriteBool(fm('> 🟩 **SEED-WRITE:** no — docs only.')), false);
});

test('seedWriteBool — bare 🟥 banner (no YES/NO) → true', () => {
  assert.equal(seedWriteBool(fm('> 🟥 **SEED-WRITE**')), true);
});

test('seedWriteBool — no banner at all → false (safe default)', () => {
  assert.equal(seedWriteBool(fm('Just a plan with no banner.')), false);
});

test('seedWriteBool — banner quoted in summary frontmatter is ignored (body wins)', () => {
  // summary quotes "🟥 SEED-WRITE" verbatim, but the BODY banner is 🟩 → false
  const content = `---\nsummary: '🟥 SEED-WRITE: yes is mentioned here'\n---\n\n# T\n\n> 🟩 **SEED-WRITE:** no\n`;
  assert.equal(seedWriteBool(content), false);
});

test('upsertFrontmatterKey — inserts a missing key before the closing ---', () => {
  const res = upsertFrontmatterKey(fm('> 🟩 **SEED-WRITE:** no'), 'seedWrite', 'false');
  assert.equal(res.changed, true);
  assert.match(res.content, /^seedWrite: false$/m);
  // precise: the key sits INSIDE the frontmatter block — its line index is > 0 (open
  // fence) and < the closing-fence index, not merely "somewhere before the 2nd ---".
  const ls = res.content.split('\n');
  const close = ls.indexOf('---', 1);
  const keyAt = ls.indexOf('seedWrite: false');
  assert.ok(keyAt > 0 && keyAt < close, `key at ${keyAt}, close at ${close}`);
});

test('upsertFrontmatterKey — replaces an existing key in place', () => {
  const start = `---\nsummary: 'x'\nseedWrite: false\n---\n\n# T\n`;
  const res = upsertFrontmatterKey(start, 'seedWrite', 'true');
  assert.equal(res.changed, true);
  assert.match(res.content, /^seedWrite: true$/m);
  assert.doesNotMatch(res.content, /seedWrite: false/);
});

test('upsertFrontmatterKey — idempotent when value already matches', () => {
  const start = `---\nsummary: 'x'\nseedWrite: true\n---\n\n# T\n`;
  const res = upsertFrontmatterKey(start, 'seedWrite', 'true');
  assert.equal(res.changed, false);
  assert.equal(res.content, start);
});

test('upsertFrontmatterKey — no frontmatter → untouched + noFrontmatter flag', () => {
  const start = `# T\n\nno frontmatter here\n`;
  const res = upsertFrontmatterKey(start, 'seedWrite', 'true');
  assert.equal(res.changed, false);
  assert.equal(res.noFrontmatter, true);
  assert.equal(res.content, start);
});

test('upsertFrontmatterKey — does not match a key that is a prefix of another', () => {
  const start = `---\nsummary: 'x'\nseedWriteNote: keep\n---\n\n# T\n`;
  const res = upsertFrontmatterKey(start, 'seedWrite', 'true');
  // seedWriteNote must survive; a new seedWrite line is inserted
  assert.match(res.content, /seedWriteNote: keep/);
  assert.match(res.content, /^seedWrite: true$/m);
});

test('seedWriteDrift — missing mirror is flagged missing, not drifted', () => {
  const d = seedWriteDrift(fm('> 🟥 **SEED-WRITE: YES**'));
  assert.equal(d.missing, true);
  assert.equal(d.drifted, false);
  assert.equal(d.bannerVal, true);
});

test('seedWriteDrift — present + matching → not drifted', () => {
  const content = `---\nsummary: 'x'\nseedWrite: true\n---\n\n# T\n\n> 🟥 **SEED-WRITE: YES**\n`;
  const d = seedWriteDrift(content);
  assert.equal(d.missing, false);
  assert.equal(d.drifted, false);
});

test('seedWriteDrift — present + wrong → drifted', () => {
  const content = `---\nsummary: 'x'\nseedWrite: false\n---\n\n# T\n\n> 🟥 **SEED-WRITE: YES**\n`;
  const d = seedWriteDrift(content);
  assert.equal(d.missing, false);
  assert.equal(d.drifted, true);
  assert.equal(d.bannerVal, true);
  assert.equal(d.fmVal, 'false');
});

test('upsertFrontmatterKey — CRLF file: idempotent + preserves CRLF', () => {
  const crlf = `---\r\nsummary: 'x'\r\nseedWrite: true\r\n---\r\n\r\n# T\r\n`;
  const res = upsertFrontmatterKey(crlf, 'seedWrite', 'true');
  assert.equal(res.changed, false, 'already-correct CRLF key must not churn');
  const inserting = upsertFrontmatterKey(
    `---\r\nsummary: 'x'\r\n---\r\n\r\n# T\r\n`,
    'seedWrite',
    'false',
  );
  assert.equal(inserting.changed, true);
  assert.match(
    inserting.content,
    /seedWrite: false\r\n/,
    'inserted line must carry the file CRLF, not a bare LF',
  );
  assert.doesNotMatch(inserting.content, /[^\r]\nseedWrite/, 'no LF-only line inside a CRLF file');
});

test('upsertFrontmatterKey — indented --- inside a block-scalar summary is NOT the fence', () => {
  // a YAML block scalar whose body contains a markdown rule `---`, plus a real seedWrite below it.
  // plan 1328 (sonnet-review finding): the shared build-index-lib frontmatterEnd carries this same
  // leading-whitespace exclusion byte-for-byte, so folding this file's upsertFrontmatterKey into
  // the shared helper does not regress this guard.
  const content = `---\nsummary: |\n  Line one.\n  ---\n  Line three.\nseedWrite: false\n---\n\n# T\n\n> 🟥 **SEED-WRITE: YES**\n`;
  const res = upsertFrontmatterKey(content, 'seedWrite', 'true');
  // the existing key is REPLACED in place (not a second key spliced mid-summary)
  assert.equal((res.content.match(/^seedWrite:/gm) || []).length, 1, 'exactly one seedWrite key');
  assert.match(res.content, /^seedWrite: true$/m);
  // the summary body survives intact, in order
  assert.match(res.content, /Line one\.\n {2}---\n {2}Line three\./);
});

test('upsertFrontmatterKey — no-space `key:value` is replaced in place, not duplicated', () => {
  const start = `---\nsummary: 'x'\nseedWrite:false\n---\n\n# T\n`;
  const res = upsertFrontmatterKey(start, 'seedWrite', 'true');
  assert.equal(
    (res.content.match(/^seedWrite:/m) ? res.content.match(/seedWrite:/g) : []).length,
    1,
  );
  assert.match(res.content, /^seedWrite: true$/m);
});

test('apply recomputes the whole mirror mutation on each publication attempt and writes no files', () => {
  const rel = 'docs/superpowers/plans/ready/100-Coord-example.md';
  const writes = [];
  const result = main([], {
    repoDir: 'fixture',
    publish: (_dir, { mutate }) => {
      for (const banner of ['> 🟥 **SEED-WRITE: YES**', '> 🟩 **SEED-WRITE: NO**']) {
        writes.push(mutate({ list: () => [rel], read: () => fm(banner) }));
      }
    },
  });
  assert.equal(result, 0);
  assert.match(writes[0][rel], /^seedWrite: true$/m);
  assert.match(writes[1][rel], /^seedWrite: false$/m);
});

// plan 6874 A5: the argument code runs before any read or write; never spawn the real command.
function argRun(t, argv) {
  const calls = [];
  const out = [];
  const err = [];
  t.mock.method(console, 'log', (...a) => out.push(a.join(' ')));
  t.mock.method(console, 'error', (...a) => err.push(a.join(' ')));
  const code = main(argv, {
    repoDir: 'fixture',
    readIo: () => {
      calls.push('readIo');
      return { list: () => [], read: () => '' };
    },
    publish: () => calls.push('publish'),
  });
  return { code, calls, out: out.join('\n'), err: err.join('\n') };
}

test('--help and -h print usage on stdout, exit 0, and touch neither the reader nor the writer', (t) => {
  for (const flag of ['--help', '-h']) {
    const r = argRun(t, [flag]);
    assert.equal(r.code, 0, flag);
    assert.deepEqual(r.calls, [], flag);
    assert.match(r.out, /^usage: stamp-plan-seedwrite\.mjs/, flag);
  }
});

test('an unknown flag or stray argument exits 2 with usage and touches neither the reader nor the writer', (t) => {
  for (const argv of [['--bogus'], ['extra'], ['--check', '--bogus']]) {
    const r = argRun(t, argv);
    assert.equal(r.code, 2, argv.join(' '));
    assert.deepEqual(r.calls, [], argv.join(' '));
    assert.match(r.err, /usage:/, argv.join(' '));
  }
  assert.match(argRun(t, ['--bogus']).err, /--bogus/);
});

test('--check reads and never publishes', (t) => {
  const r = argRun(t, ['--check']);
  assert.equal(r.code, 0);
  assert.deepEqual(r.calls, ['readIo']);
});
