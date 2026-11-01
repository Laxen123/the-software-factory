import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
// scripts/stamp-blocked-by.test.mjs — name-paired tests for scripts/stamp-blocked-by.mjs, a NEW
// module (plan 4324). The mirror's own computation is covered in coord/blocked-by-lib.test.mjs;
// this file pins the corpus-wide drift walk and the `--check` exit codes against a real (tiny,
// throwaway) git repo, since `--check` reads the tracked-file list through `git ls-files`.
// Run: node --test scripts/stamp-blocked-by.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';
import { gitRepoIsolatedEnv } from './child-env.mjs';
import { makeIsolatedRepo, runTool } from '../test-helpers/isolated-plan-repo.mjs';
// front-door-ok: existing exported pure drift contract; this change only aliases the CLI entrypoint for fixture IO.
import { computeMirrorDrift, main as storedMain } from './stamp-blocked-by.mjs';
import { ioFromDir } from './tree-io.mjs';
import { syncBlockedByMirror } from './blocked-by-lib.mjs';

const mkdtempSync = trackedMkdtempSync();
// Explicit fixture input for index-only temporary repositories.
const main = (argv) => storedMain(argv, { readSnapshot: (dir) => ({ reader: ioFromDir(dir) }) });
const P = 'docs/superpowers/plans';
const plan = (blockedBy, fm = '') =>
  `---\nsummary: 'x'\n${fm}---\n\n# T\n\n> 🟩 **SEED-WRITE: NO** — tooling.\n\n` +
  (blockedBy ? `**Blocked-by:** ${blockedBy}\n\n` : '') +
  'body\n';

// A tiny corpus: one blocker in archive/, one blocked plan, one ready plan.
const corpus = (overrides = {}) => ({
  [`${P}/archive/4299-Pipe-wix-capture.md`]: plan(null),
  [`${P}/waiting-blocked/4316-FABLE-Pipe-tab-union.md`]: plan('plan 4299 (the Wix capture)'),
  [`${P}/ready/4304-FABLE-Pipe-campaign.md`]: plan(null),
  ...overrides,
});
const entriesOf = (files) => Object.entries(files).map(([rel, content]) => ({ rel, content }));
const synced = (rel, content, rels) =>
  syncBlockedByMirror(content, {
    folder: rel.slice(P.length + 1).split('/')[0],
    basename: rel.split('/').pop(),
    planRels: rels,
  }).content;

test('computeMirrorDrift: an unstamped waiting-blocked plan is drift; others are not', () => {
  const { drifted, unresolved } = computeMirrorDrift(entriesOf(corpus()));
  assert.deepEqual(
    drifted.map((d) => d.rel),
    [`${P}/waiting-blocked/4316-FABLE-Pipe-tab-union.md`],
  );
  assert.match(drifted[0].content, /^blockedBy: \["\[\[4299-Pipe-wix-capture\]\]"\]$/m);
  assert.deepEqual(unresolved, []);
});

test('computeMirrorDrift: a synced corpus is clean; a key left behind OUTSIDE waiting-blocked is drift', () => {
  const files = corpus();
  const rels = Object.keys(files);
  const wb = `${P}/waiting-blocked/4316-FABLE-Pipe-tab-union.md`;
  files[wb] = synced(wb, files[wb], rels);
  assert.deepEqual(computeMirrorDrift(entriesOf(files)).drifted, []);
  // the same stamped body sitting in ready/ (moved by a writer that does not sync) is drift
  const moved = { ...files };
  delete moved[wb];
  moved[`${P}/ready/4316-FABLE-Pipe-tab-union.md`] = files[wb];
  const { drifted } = computeMirrorDrift(entriesOf(moved));
  assert.deepEqual(
    drifted.map((d) => d.rel),
    [`${P}/ready/4316-FABLE-Pipe-tab-union.md`],
  );
  assert.doesNotMatch(drifted[0].content, /^blocked(By|Reason):/m);
});

test('computeMirrorDrift: a RENAMED blocker leaves a stale wikilink, which is drift', () => {
  const files = corpus();
  const rels = Object.keys(files);
  const wb = `${P}/waiting-blocked/4316-FABLE-Pipe-tab-union.md`;
  files[wb] = synced(wb, files[wb], rels);
  delete files[`${P}/archive/4299-Pipe-wix-capture.md`];
  files[`${P}/archive/4299-FABLE-Pipe-wix-capture.md`] = plan(null);
  const { drifted } = computeMirrorDrift(entriesOf(files));
  assert.deepEqual(
    drifted.map((d) => d.rel),
    [wb],
  );
  assert.match(drifted[0].content, /\[\[4299-FABLE-Pipe-wix-capture\]\]/);
});

test('computeMirrorDrift: an unresolved blocker id is reported; plans/ root files are skipped', () => {
  const { unresolved, drifted } = computeMirrorDrift(
    entriesOf(
      corpus({
        [`${P}/waiting-blocked/4316-FABLE-Pipe-tab-union.md`]: plan('plan 9876'),
        [`${P}/FOG.md`]: plan(null, 'blockedBy: []\n'),
      }),
    ),
  );
  assert.deepEqual(unresolved, [
    { rel: `${P}/waiting-blocked/4316-FABLE-Pipe-tab-union.md`, ids: ['9876'] },
  ]);
  assert.ok(!drifted.some((d) => d.rel.endsWith('FOG.md')));
});

// A throwaway git repo whose INDEX carries the corpus (no commit needed: --check lists via
// `git ls-files`, which reads the index). Built under the OS temp dir, which is not inside any
// repository; the test asserts nothing about that, it only needs its own repo.
function repoWith(files) {
  const dir = mkdtempSync(join(tmpdir(), 'stamp-blocked-by-'));
  const env = gitRepoIsolatedEnv();
  execFileSync('git', ['init', '-q', dir], { env, stdio: 'pipe' });
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(dir, dirname(rel)), { recursive: true });
    writeFileSync(join(dir, rel), content);
  }
  execFileSync('git', ['-C', dir, '-c', 'core.autocrlf=false', 'add', '-A'], {
    env,
    stdio: 'pipe',
  });
  return dir;
}

function quietly(fn) {
  const { log, error, warn } = console;
  const out = [];
  console.log = console.error = console.warn = (...a) => out.push(a.join(' '));
  try {
    return { code: fn(), out: out.join('\n') };
  } finally {
    Object.assign(console, { log, error, warn });
  }
}

test('--check exits 1 on drift and names the drifted plan; 0 once the corpus is synced', () => {
  const files = corpus();
  const drifty = repoWith(files);
  const r1 = quietly(() => main(['--check', '--repo', drifty]));
  assert.equal(r1.code, 1);
  assert.match(r1.out, /4316-FABLE-Pipe-tab-union\.md/);
  assert.match(r1.out, /--apply/);

  const rels = Object.keys(files);
  const wb = `${P}/waiting-blocked/4316-FABLE-Pipe-tab-union.md`;
  const clean = repoWith({ ...files, [wb]: synced(wb, files[wb], rels) });
  const r2 = quietly(() => main(['--check', '--repo', clean]));
  assert.equal(r2.code, 0);
  assert.match(r2.out, /no drift across 3 tracked plan/);
});

// ── plan 4357: a waiting-blocked/ plan must name a real plan; a stray blockedBy link is flagged ──

const WB_NOPLAN = `${P}/waiting-blocked/4295-Infra-cond-only.md`;

test('computeMirrorDrift: a live condition-only Blocked-by is reported in noPlan (unknown id too)', () => {
  const files = corpus({
    [WB_NOPLAN]: plan('origin/master red on frontend rule 35a'),
    [`${P}/waiting-blocked/4296-Infra-typo.md`]: plan('plan 9876 lands'),
  });
  const { noPlan } = computeMirrorDrift(entriesOf(files));
  assert.deepEqual(noPlan.sort(), [WB_NOPLAN, `${P}/waiting-blocked/4296-Infra-typo.md`]);
});

test('computeMirrorDrift: a non-waiting-blocked plan (even cleared or condition-only) is not in noPlan', () => {
  const files = corpus({
    [`${P}/waiting-operator/4297-Infra-cleared.md`]: plan('none — 4299 landed 2026-09-29'),
    [`${P}/waiting-operator/4298-Infra-op.md`]: plan('[axis: scope] which market first'),
  });
  assert.deepEqual(computeMirrorDrift(entriesOf(files)).noPlan, []);
});

test('computeMirrorDrift: a waiting-blocked plan whose only Blocked-by line is cleared/struck is in noPlan (2cc1a2, fd6947, c77aaa, ae6f05)', () => {
  const cleared = `${P}/waiting-blocked/4297-Infra-cleared.md`;
  const struck = `${P}/waiting-blocked/4299-Infra-struck.md`;
  const files = corpus({
    [cleared]: plan('none — 4299 landed 2026-09-29'),
    [struck]: plan('~~plan 4345 lands~~'),
  });
  assert.deepEqual(computeMirrorDrift(entriesOf(files)).noPlan.sort(), [cleared, struck].sort());
});

test('computeMirrorDrift: a frontmatter blockedBy link resolving to no plan file is a strayLink', () => {
  const rel = `${P}/parked/after-pipeline-rework/4347-Pipe-rerun.md`;
  const files = corpus({ [rel]: plan(null, 'blockedBy: ["[[20260929]]"]\n') });
  const { strayLinks } = computeMirrorDrift(entriesOf(files));
  assert.deepEqual(strayLinks, [{ rel, links: ['20260929'] }]);
});

test('computeMirrorDrift: a waiting-blocked plan with NO Blocked-by line at all is in noPlan (f160d5)', () => {
  const rel = `${P}/waiting-blocked/4294-Infra-lineless.md`;
  const { noPlan } = computeMirrorDrift(entriesOf(corpus({ [rel]: plan(null) })));
  assert.deepEqual(noPlan, [rel]);
});

test('computeMirrorDrift: a bare blockedBy link to an id two tracked plans share is not a strayLink (16d964, 58348c)', () => {
  const rel = `${P}/parked/after-x/4350-Infra-dep.md`;
  const files = corpus({
    [`${P}/ready/4360-Infra-twin-a.md`]: plan(null),
    [`${P}/archive/4360-Infra-twin-b.md`]: plan(null),
    [rel]: plan(null, 'blockedBy: ["[[4360]]"]\n'),
  });
  assert.deepEqual(computeMirrorDrift(entriesOf(files)).strayLinks, []);
  // keep-the-old-case: a link to an id no plan claims is still stray
  files[rel] = plan(null, 'blockedBy: ["[[4361]]"]\n');
  assert.deepEqual(computeMirrorDrift(entriesOf(files)).strayLinks, [{ rel, links: ['4361'] }]);
});

test('--check exits 1 and names a condition-only waiting-blocked plan even when the mirror is synced', () => {
  const files = corpus({ [WB_NOPLAN]: plan('master is red') });
  const rels = Object.keys(files);
  const wb = `${P}/waiting-blocked/4316-FABLE-Pipe-tab-union.md`;
  const dir = repoWith({
    ...files,
    [wb]: synced(wb, files[wb], rels),
    [WB_NOPLAN]: synced(WB_NOPLAN, files[WB_NOPLAN], rels),
  });
  const r = quietly(() => main(['--check', '--repo', dir]));
  assert.equal(r.code, 1);
  assert.match(r.out, /name NO real blocking plan/);
  assert.match(r.out, /4295-Infra-cond-only\.md/);
});

test('usage errors exit 2: neither/both modes, an unknown flag, --repo without a value', () => {
  for (const argv of [[], ['--check', '--apply'], ['--check', '--bogus'], ['--check', '--repo']])
    assert.equal(quietly(() => main(argv)).code, 2, JSON.stringify(argv));
});

// ── plan 5400: --apply publishes the re-stamped plans as blobs straight to origin/master ──

test('--apply publishes the drifted plan to origin/master in one commit; a rerun is a no-op', () => {
  const repo = makeIsolatedRepo({
    prefix: 'stamp-blocked-by-apply',
    startFolder: 'waiting-blocked',
    basename: '4316-Pipe-tab-union.md',
    body: plan('plan 4299 (the Wix capture)'),
  });
  try {
    const blocker = `${P}/archive/4299-Pipe-wix-capture.md`;
    mkdirSync(join(repo.dir, dirname(blocker)), { recursive: true });
    writeFileSync(join(repo.dir, blocker), plan(null));
    repo.g('add', '-A');
    repo.g('commit', '-qm', 'blocker fixture');
    repo.g('push', '-q', 'origin', 'master');
    const before = repo.g('rev-parse', 'origin/master').trim();

    const r = runTool(repo.dir, ['--apply'], repo.toolPath('stamp-blocked-by.mjs'));
    assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /re-stamped 1 plan/);
    repo.g('fetch', '-q', 'origin', 'master');
    assert.equal(repo.g('rev-list', '--count', `${before}..origin/master`).trim(), '1');
    assert.match(
      repo.g('show', `origin/master:${P}/waiting-blocked/4316-Pipe-tab-union.md`),
      /^blockedBy: \["\[\[4299-Pipe-wix-capture\]\]"\]$/m,
    );
    assert.match(
      repo.g('show', '-s', '--format=%B', 'origin/master'),
      /Coord-Write: stamp-blocked-by/,
    );

    const after = repo.g('rev-parse', 'origin/master').trim();
    const again = runTool(repo.dir, ['--apply'], repo.toolPath('stamp-blocked-by.mjs'));
    assert.equal(again.code, 0, `${again.stdout}\n${again.stderr}`);
    assert.match(again.stdout, /no drift/);
    repo.g('fetch', '-q', 'origin', 'master');
    assert.equal(repo.g('rev-parse', 'origin/master').trim(), after);
  } finally {
    repo.cleanup();
  }
});
