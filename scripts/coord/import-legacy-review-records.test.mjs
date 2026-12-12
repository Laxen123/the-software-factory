import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
// name-pair of a genuinely new module (plan 5742 B1: the one-shot legacy review-marker import)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeBareOrigin } from '../test-helpers/coord-git-fixtures.mjs';
import {
  readReviewRecord,
  buildReviewRecord,
  writeReviewRecord,
  familyKeyPatchId,
} from './review-record-store.mjs';
import { main } from './import-legacy-review-records.mjs';

const g = (dir, ...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' }).trim();

const MUST_FIX = {
  file: 'scripts/a.mjs',
  line: 1,
  summary: 'off-by-one in the loop',
  failure_scenario: 'the last item is skipped',
  angle: 'correctness',
  evidence: 'scripts/a.mjs:1',
  verdict: 'CONFIRMED',
  kind: 'correctness',
  preExisting: false,
  preExistingWhy: 'introduced by this branch',
  blocksLand: true,
  blocksLandWhy: 'wrong output',
  disposition: { type: 'fixed' },
};

function put(dir, rel, body) {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), body);
}

// A bare origin with: branch worktree-<slug> (one reviewable commit) and, on master, a session
// entry owning that branch whose marker line names the branch tip.
function fixture({
  planId,
  markerVerdict,
  detail = 'gpt-review f=12 v=4 adj=1',
  sidecar,
  sidecarSha = null,
  family = 'Review',
  ownerless = false,
  baseConfig = null,
  deleteTipConfig = false,
}) {
  const ctx = makeBareOrigin();
  const slug = `${planId}-x`;
  const { dir } = ctx;
  if (baseConfig) {
    put(dir, 'coord.config.json', JSON.stringify(baseConfig));
    g(dir, 'add', 'coord.config.json');
    g(dir, 'commit', '-qm', 'base policy');
    g(dir, 'push', '-q', 'origin', 'master');
  }
  g(dir, 'checkout', '-q', '-b', `worktree-${slug}`);
  put(dir, 'scripts/a.mjs', 'export const a = 1;\n');
  if (deleteTipConfig) {
    g(dir, 'rm', 'coord.config.json');
    put(dir, 'local-subjects/a.md', 'subject change\n');
    put(dir, 'local-seed/a.json', '{}\n');
  }
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'work');
  g(dir, 'push', '-q', 'origin', `worktree-${slug}`);
  const sha = g(dir, 'rev-parse', 'HEAD');
  g(dir, 'checkout', '-q', 'master');
  const entry = 'handoff/sessions/2026-11-07-session-1.md';
  put(
    dir,
    entry,
    `# session\n\n${ownerless ? `claim: ${slug}` : `**Branch:** \`worktree-${slug}\``}\n\n${family}: ${markerVerdict}:${detail} @ ${sha} review-round:2\n`,
  );
  g(dir, 'add', entry);
  if (sidecar) {
    const sc = entry.replace(/\.md$/, '.findings.json');
    put(
      dir,
      sc,
      JSON.stringify({
        verdict: markerVerdict,
        sha: sidecarSha ?? sha,
        rounds: 2,
        findings: sidecar,
      }),
    );
    g(dir, 'add', sc);
  }
  g(dir, 'commit', '-qm', 'session entry');
  g(dir, 'push', '-q', 'origin', 'master');
  return { ...ctx, slug, sha };
}

const run = (dir, extra = []) => {
  const out = [];
  const errs = [];
  const code = main(['--repo', dir, ...extra], {
    log: (l) => out.push(l),
    err: (l) => errs.push(l),
  });
  return { code, out, errs };
};

test('imports the newest marker + sidecar into a record, keeping dispositions', () => {
  const ctx = fixture({ planId: '5801', markerVerdict: 'BUGS-FOUND', sidecar: [MUST_FIX] });
  try {
    const r = run(ctx.dir);
    assert.equal(r.code, 0, r.errs.join('\n'));
    assert.match(r.out.join('\n'), /5801-x: imported/);
    const { record } = readReviewRecord(ctx.dir, '5801');
    assert.equal(record.verdict, 'BUGS-FOUND');
    assert.equal(record.tip, ctx.sha);
    assert.equal(record.round, 2);
    assert.deepEqual(record.writer.kind, 'imported');
    assert.equal(record.contentFingerprint, null);
    assert.equal(record.method.lane, 'gpt-review');
    assert.deepEqual(record.method.counts, { f: 12, v: 4, adj: 1 });
    assert.equal(record.findings.length, 1);
    assert.deepEqual(record.findings[0].disposition, { type: 'fixed' });
  } finally {
    ctx.cleanup();
  }
});

test('a second run is a no-op', () => {
  const ctx = fixture({ planId: '5802', markerVerdict: 'BUGS-FOUND', sidecar: [MUST_FIX] });
  try {
    assert.equal(run(ctx.dir).code, 0);
    const before = readReviewRecord(ctx.dir, '5802');
    const r = run(ctx.dir);
    assert.equal(r.code, 0);
    assert.match(r.out.join('\n'), /5802-x: skipped \(record-exists\)/);
    assert.equal(readReviewRecord(ctx.dir, '5802').refTip, before.refTip);
  } finally {
    ctx.cleanup();
  }
});

test('a NITS marker with no sidecar is skipped', () => {
  const ctx = fixture({ planId: '5803', markerVerdict: 'NITS' });
  try {
    const r = run(ctx.dir);
    assert.equal(r.code, 0);
    assert.match(r.out.join('\n'), /5803-x: skipped \(no-findings-sidecar\)/);
    assert.equal(readReviewRecord(ctx.dir, '5803').record, null);
  } finally {
    ctx.cleanup();
  }
});

test('a verdict the findings do not support is skipped as verdict-mismatch', () => {
  const ctx = fixture({ planId: '5804', markerVerdict: 'PASS', sidecar: [MUST_FIX] });
  try {
    const r = run(ctx.dir);
    assert.match(
      r.out.join('\n'),
      /5804-x: skipped \(verdict-mismatch: marker PASS, findings compute BUGS-FOUND\)/,
    );
    assert.equal(readReviewRecord(ctx.dir, '5804').record, null);
  } finally {
    ctx.cleanup();
  }
});

test('an existing record is never overwritten', () => {
  const ctx = fixture({ planId: '5805', markerVerdict: 'BUGS-FOUND', sidecar: [MUST_FIX] });
  try {
    const existing = buildReviewRecord({
      planId: '5805',
      patchId: 'abc1234def',
      tip: ctx.sha,
      findings: [],
      method: { lane: 'gpt-review' },
      writer: { kind: 'runner' },
    });
    writeReviewRecord(ctx.dir, existing);
    const r = run(ctx.dir);
    assert.match(r.out.join('\n'), /5805-x: skipped \(record-exists\)/);
    assert.equal(readReviewRecord(ctx.dir, '5805').record.verdict, 'PASS');
  } finally {
    ctx.cleanup();
  }
});

test('--dry reports the import and writes nothing', () => {
  const ctx = fixture({ planId: '5806', markerVerdict: 'BUGS-FOUND', sidecar: [MUST_FIX] });
  try {
    const r = run(ctx.dir, ['--dry']);
    assert.equal(r.code, 0, r.errs.join('\n'));
    assert.match(r.out.join('\n'), /5806-x: would import/);
    assert.equal(readReviewRecord(ctx.dir, '5806').record, null);
    assert.equal(readReviewRecord(ctx.dir, '5806').refTip, null, 'no reviews ref was created');
  } finally {
    ctx.cleanup();
  }
});

test('--slug narrows the run to the named slugs', () => {
  const ctx = fixture({ planId: '5807', markerVerdict: 'BUGS-FOUND', sidecar: [MUST_FIX] });
  try {
    const r = run(ctx.dir, ['--slug', 'no-such-slug']);
    assert.equal(r.code, 0);
    assert.doesNotMatch(r.out.join('\n'), /5807-x/);
    assert.equal(readReviewRecord(ctx.dir, '5807').record, null);
  } finally {
    ctx.cleanup();
  }
});

test('a batch-train slug imports under the whole slug (S15)', () => {
  const ctx = fixture({ planId: 'batch-coord', markerVerdict: 'BUGS-FOUND', sidecar: [MUST_FIX] });
  try {
    const r = run(ctx.dir);
    assert.equal(r.code, 0, r.errs.join('\n'));
    assert.match(r.out.join('\n'), /batch-coord-x: imported/);
    const { record } = readReviewRecord(ctx.dir, 'batch-coord-x');
    assert.equal(record.planId, 'batch-coord-x');
    assert.equal(record.tip, ctx.sha);
  } finally {
    ctx.cleanup();
  }
});

const OLD_SHA = '1234567890abcdef1234567890abcdef12345678';

test('a PASS marker beside an older-sha sidecar imports PASS with zero findings', () => {
  const ctx = fixture({
    planId: '5808',
    markerVerdict: 'PASS',
    sidecar: [MUST_FIX],
    sidecarSha: OLD_SHA,
  });
  try {
    const r = run(ctx.dir);
    assert.equal(r.code, 0, r.errs.join('\n'));
    assert.match(r.out.join('\n'), /5808-x: imported/);
    const { record } = readReviewRecord(ctx.dir, '5808');
    assert.equal(record.verdict, 'PASS');
    assert.equal(record.findings.length, 0);
  } finally {
    ctx.cleanup();
  }
});

test('a BUGS-FOUND marker beside an older-sha sidecar skips as no-findings-sidecar', () => {
  const ctx = fixture({
    planId: '5809',
    markerVerdict: 'BUGS-FOUND',
    sidecar: [MUST_FIX],
    sidecarSha: OLD_SHA,
  });
  try {
    const r = run(ctx.dir);
    assert.match(r.out.join('\n'), /5809-x: skipped \(no-findings-sidecar\)/);
    assert.equal(readReviewRecord(ctx.dir, '5809').record, null);
  } finally {
    ctx.cleanup();
  }
});

test('no git fatal line reaches stderr while the reviews ref is absent', () => {
  const ctx = fixture({ planId: '5811', markerVerdict: 'BUGS-FOUND', sidecar: [MUST_FIX] });
  try {
    const shim = new URL('../import-legacy-review-records.mjs', import.meta.url);
    const r = spawnSync(process.execPath, [fileURLToPath(shim), '--repo', ctx.dir, '--dry'], {
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /5811-x: would import/);
    assert.doesNotMatch(r.stderr, /fatal:/);
  } finally {
    ctx.cleanup();
  }
});

import { registerLiveCheckPaths } from './reviewable-paths.mjs';
registerLiveCheckPaths((path) => path === 'scripts/a.mjs');
for (const [family, label, verdict, detail] of [
  ['wiki', 'Wiki', 'SKIP', 'no durable learning'],
  ['conclusion', 'Conclusion', 'UNDERDETERMINED', 'missing registry source'],
  ['liveCheck', 'LiveCheck', 'PASS-NOTES', 'judge=codex recipes=a,b ref=prod — tooltip lags'],
]) {
  test(`imports ${family}'s current legacy decision and detail exactly once`, () => {
    const ctx = fixture({ planId: '5787', markerVerdict: verdict, detail, family: label });
    try {
      const result = run(ctx.dir, ['--family', family]);
      assert.equal(result.code, 0, result.errs.join('\n'));
      assert.match(result.out.join('\n'), /5787-x: imported/);
      const record = readReviewRecord(ctx.dir, '5787', family).record;
      assert.equal(record.verdict, verdict);
      assert.equal(record.detail, detail);
      assert.equal(record.writer.kind, 'imported');
      const again = run(ctx.dir, ['--family', family]);
      assert.equal(again.code, 0, again.errs.join('\n'));
      assert.match(again.out.join('\n'), /record-exists/);
    } finally {
      ctx.cleanup();
    }
  });
}

test('wiki import skips a legacy decision whose family key differs from the branch tip', () => {
  const ctx = fixture({
    planId: '5787',
    markerVerdict: 'SKIP',
    detail: 'nothing durable',
    family: 'Wiki',
  });
  try {
    g(ctx.dir, 'checkout', '-q', `worktree-${ctx.slug}`);
    put(ctx.dir, 'scripts/a.mjs', 'export const a = 2;\n');
    g(ctx.dir, 'commit', '-qam', 'changed source');
    g(ctx.dir, 'push', '-q', 'origin', `worktree-${ctx.slug}`);
    const result = run(ctx.dir, ['--family', 'wiki']);
    assert.equal(result.code, 0, result.errs.join('\n'));
    assert.match(result.out.join('\n'), /stale-marker/);
    assert.equal(readReviewRecord(ctx.dir, '5787', 'wiki').record, null);
  } finally {
    ctx.cleanup();
  }
});

for (const [family, label, verdict] of [
  ['review', 'Review', 'PASS'],
  ['wiki', 'Wiki', 'SKIP'],
  ['conclusion', 'Conclusion', 'UPHELD'],
  ['liveCheck', 'LiveCheck', 'PASS'],
]) {
  test(`ownerless legacy ${family} entry is ${family === 'review' ? 'imported' : 'skipped'}`, () => {
    const ctx = fixture({ planId: '5787', markerVerdict: verdict, family: label, ownerless: true });
    try {
      const result = run(ctx.dir, ['--family', family, '--dry']);
      assert.equal(result.code, 0, result.errs.join('\n'));
      assert.match(
        result.out.join('\n'),
        family === 'review' ? /5787-x: would import/ : /5787-x: skipped/,
        'ownerless new-family marker must be skipped',
      );
    } finally {
      ctx.cleanup();
    }
  });
}

test('coord CLI refuses unregistered liveCheck before repository access', () => {
  const cli = fileURLToPath(new URL('./import-legacy-review-records.mjs', import.meta.url));
  const result = spawnSync(
    process.execPath,
    [cli, '--family', 'liveCheck', '--repo', '/not-a-repo'],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 2, 'unregistered liveCheck must exit 2');
  assert.match(
    result.stderr.trim(),
    /node scripts\/import-legacy-review-records.mjs --family liveCheck/,
  );
  assert.equal(result.stderr.trim().split('\n').length, 1);
});

test('importer resolves session paths from origin master despite working-tree config drift', () => {
  const ctx = fixture({ planId: '5809', markerVerdict: 'PASS' });
  try {
    put(ctx.dir, 'coord.config.json', '{}');
    g(ctx.dir, 'add', 'coord.config.json');
    g(ctx.dir, 'commit', '-qm', 'origin session policy');
    g(ctx.dir, 'push', '-q', 'origin', 'master');
    put(ctx.dir, 'coord.config.json', JSON.stringify({ handoffDir: 'elsewhere' }));
    const result = run(ctx.dir);
    assert.equal(result.code, 0, result.errs.join('\n'));
    assert.match(result.out.join('\n'), /5809-x: imported/);
    assert.equal(readReviewRecord(ctx.dir, '5809').record.verdict, 'PASS');
  } finally {
    ctx.cleanup();
  }
});

test('importer uses origin defaults when only the working tree has session-path config', () => {
  const ctx = fixture({ planId: '5810', markerVerdict: 'PASS' });
  try {
    put(ctx.dir, 'coord.config.json', JSON.stringify({ handoffDir: 'elsewhere' }));
    const result = run(ctx.dir);
    assert.equal(result.code, 0, result.errs.join('\n'));
    assert.match(result.out.join('\n'), /5810-x: imported/);
  } finally {
    ctx.cleanup();
  }
});

for (const [family, label, verdict] of [
  ['wiki', 'Wiki', 'SKIP'],
  ['conclusion', 'Conclusion', 'UPHELD'],
]) {
  test(`${family} import keys a no-config tip off base even with divergent local config`, () => {
    const ctx = fixture({
      planId: '5800',
      family: label,
      markerVerdict: verdict,
      baseConfig: { seedShardDir: 'base-seed', wikiSubjectPatterns: ['^base-subjects/'] },
      deleteTipConfig: true,
    });
    try {
      const expected = familyKeyPatchId(ctx.dir, ctx.sha, family, { base: 'origin/master' });
      put(
        ctx.dir,
        'coord.config.json',
        JSON.stringify({
          seedShardDir: 'local-seed',
          wikiSubjectPatterns: ['^local-subjects/'],
        }),
      );
      const result = run(ctx.dir, ['--family', family]);
      assert.equal(result.code, 0, result.errs.join('\n'));
      assert.match(result.out.join('\n'), /5800-x: imported/);
      assert.equal(readReviewRecord(ctx.dir, '5800', family).record.patchId, expected);
    } finally {
      ctx.cleanup();
    }
  });
}
