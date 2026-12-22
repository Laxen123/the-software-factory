// Name-paired coverage for the new acceptance-check runner and its land-facing parser.
import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { acceptanceSectionFingerprint, main, parseAcceptanceLines } from './acceptance-check.mjs';
import { git } from './coord-git.mjs';
import { MAX_PATH_HEADROOM_DIR_SLUG, truncateDirBasename } from './dir-basename-truncate.mjs';

const ID = '7531';
const SLUG = `${ID}-acceptance`;
const GUIDE_READING = [{ path: 'guide.md', reading: 'Adds proof.' }];
const PLAN = '## Acceptance\n\n- A1. The guide documents the new step.';
const PLAN_FILES = '## Files this plan changes\n\n- `docs/guides/current/` The guide.';
const USAGE = {
  input_tokens: 17,
  output_tokens: 29,
  cache_read_input_tokens: 11,
  cache_creation_input_tokens: 31,
};

function met(overrides = {}) {
  return {
    planId: ID,
    label: 'A1',
    answer: 'met',
    evidence: 'docs/guides/current/guide.md:1 says “Updated guide”.',
    ...overrides,
  };
}

function envelope(acceptanceLines, unplannedFiles = []) {
  return {
    result: JSON.stringify({ acceptanceLines, unplannedFiles }),
    usage: USAGE,
    total_cost_usd: 0.013,
  };
}

function fakeClaude(...replies) {
  const calls = [];
  function spawn(command, args, options) {
    const child = new EventEmitter();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const reply = replies[calls.length];
    const call = { command, args, options, prompt: '' };
    calls.push(call);
    child.stdout = stdout;
    child.stderr = stderr;
    child.stdin = new Writable({
      write(chunk, _encoding, callback) {
        call.prompt += chunk.toString();
        callback();
      },
      final(callback) {
        stdout.end(JSON.stringify(reply));
        stderr.end();
        callback();
        child.emit('close', 0);
      },
    });
    return child;
  }
  return { spawn, calls };
}

function repo(t, files, { baseFiles = {}, slug = SLUG, plan = PLAN } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'acceptance-check-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  // Local temp repositories in this suite completed in under a second per Git operation.
  const run = (...args) => git(cwd, args, { timeout: 10_000 });
  const write = (path, text) => {
    const full = join(cwd, path);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, text);
  };
  run('init', '-q', '-b', `worktree-${slug}`);
  run('config', 'user.name', 'Acceptance Test');
  run('config', 'user.email', 'acceptance@example.invalid');
  run('config', 'core.hooksPath', join(cwd, 'no-hooks'));
  write(
    'coord.config.json',
    JSON.stringify({
      seedShardDir: 'data/records',
      derivedShardDirs: ['data/derived'],
    }),
  );
  for (const [path, text] of Object.entries(baseFiles)) write(path, text);
  run('add', '.');
  run('commit', '-qm', 'base');
  const base = run('rev-parse', 'HEAD').trim();
  run('update-ref', 'refs/remotes/origin/master', base);
  for (const [path, text] of Object.entries(files)) write(path, text);
  run('add', '.');
  run('commit', '-qm', 'subject');
  const tip = run('rev-parse', 'HEAD').trim();
  const errors = [];
  const logs = [];
  const records = [];
  const out = join(cwd, 'out');
  const deps = {
    cwd,
    env: { COORD_SESSION_ID: 'test-session', ANTHROPIC_API_KEY: 'overridden-key' },
    readPlans: () => ({ readPlan: (id) => (id === ID ? { text: plan } : null) }),
    fail: (line) => errors.push(line),
    log: (line) => logs.push(line),
    writeRecord: (_root, record) => records.push(record),
  };
  return { cwd, base, tip, deps, errors, logs, records, out, run, write };
}

test('canonical labelled lines take precedence and fenced examples are ignored', () => {
  assert.deepEqual(
    parseAcceptanceLines(
      [
        '## Done when',
        '- Older fallback.',
        '## Acceptance',
        '- A1. First outcome.',
        '  Proof continues here.',
        'A2 Second outcome.',
        '- **A3.** Third outcome.',
        '```md',
        'A4. Example only.',
        '```',
        '## Next',
        '- A5. Outside.',
      ].join('\n'),
    ),
    [
      { label: 'A1', text: 'First outcome. Proof continues here.' },
      { label: 'A2', text: 'Second outcome.' },
      { label: 'A3', text: 'Third outcome.' },
    ],
  );
});

test('older Acceptance and Done when sections label top-level list entries by position', () => {
  for (const heading of ['Acceptance and verification', 'Done when']) {
    assert.deepEqual(
      parseAcceptanceLines(
        [
          `## ${heading}`,
          'Prose.',
          '7. First outcome.',
          '+ Second outcome.',
          '  - Supporting detail.',
          '## Next',
          '- Outside.',
        ].join('\n'),
      ),
      [
        { label: '#1', text: 'First outcome.' },
        { label: '#2', text: 'Second outcome. - Supporting detail.' },
      ],
    );
  }
  assert.deepEqual(
    parseAcceptanceLines('## Acceptance\nProse only.\n## Notes\n- A1. Outside.'),
    [],
  );
});

test('fingerprint ignores whitespace and other sections, and tracks batch member order', () => {
  const other = '## Done when\n- Complete.';
  const rewrapped =
    '##  Acceptance\r\n- A1.   The guide documents the new step.\r\n## Notes\nAnything.';
  const first = acceptanceSectionFingerprint(PLAN);
  assert.equal(first.text, PLAN);
  assert.match(first.hash, /^[a-f0-9]{64}$/);
  assert.equal(first.hash, acceptanceSectionFingerprint(rewrapped).hash);
  assert.notEqual(first.hash, acceptanceSectionFingerprint(PLAN.replace('new', 'existing')).hash);
  assert.equal(acceptanceSectionFingerprint([PLAN, other]).text, `${PLAN}\n\n${other}`);
  assert.notEqual(
    acceptanceSectionFingerprint([PLAN, other]).hash,
    acceptanceSectionFingerprint([other, PLAN]).hash,
  );
});

test('A6: docs-only committed diff gets a runner record keyed over all paths', async (t) => {
  const fixture = repo(
    t,
    { 'docs/guides/current/guide.md': 'Updated guide\n' },
    { plan: `${PLAN}\n\n${PLAN_FILES}` },
  );
  const model = fakeClaude(envelope([met()]));
  assert.equal(
    await main([SLUG], { ...fixture.deps, spawn: model.spawn }),
    0,
    fixture.errors.join('\n'),
  );
  assert.equal(fixture.records.length, 1);
  const [record] = fixture.records;
  assert.equal(record.verdict, 'ALL-MET');
  assert.equal(record.family, 'acceptance');
  assert.equal(record.writer.kind, 'runner');
  assert.equal(record.writer.sessionId, 'test-session');
  assert.equal(record.contentFingerprint, acceptanceSectionFingerprint(PLAN).hash);
  assert.match(record.patchId, /^[a-f0-9]+$/);
  assert.deepEqual(record.findings, []);
  assert.deepEqual(record.unplannedFiles, []);
  assert.deepEqual(record.acceptanceLines, [
    {
      ...met(),
      text: 'The guide documents the new step.',
    },
  ]);
  const [call] = model.calls;
  assert.equal(call.command, 'claude');
  assert.equal(relative(fixture.cwd, call.options.cwd), '');
  assert.equal(call.options.env.ANTHROPIC_API_KEY, undefined);
  assert.ok(call.args.includes('opus'));
  assert.ok(call.args.includes('high'));
  assert.ok(call.args.includes('dontAsk'));
  assert.ok(!call.args.includes('--dangerously-skip-permissions'));
  assert.match(call.prompt, /\+Updated guide/);
});

test('8138: a path under the possible section counts as planned, so only truly unlisted paths are unplanned', async (t) => {
  const possible = '## Files this plan may change\n\n- `docs/maybe/notes.md` Possibly edited.';
  const files = {
    'docs/guides/current/guide.md': 'Updated guide\n',
    'docs/maybe/notes.md': 'Possible edit\n',
    'docs/stray/other.md': 'Never listed\n',
  };
  const fixture = repo(t, files, { plan: `${PLAN}\n\n${PLAN_FILES}\n\n${possible}` });
  const reading = (path) => ({ path, reading: 'Adds an unlisted document.' });
  const model = fakeClaude(envelope([met()], [reading('docs/stray/other.md')]));
  assert.equal(
    await main([SLUG], { ...fixture.deps, spawn: model.spawn }),
    0,
    fixture.errors.join('\n'),
  );
  assert.match(model.calls[0].prompt, /Unplanned paths: \["docs\/stray\/other.md"\]/);
  // control: without the possible section the possible file is unplanned too
  const control = repo(t, files, { plan: `${PLAN}\n\n${PLAN_FILES}` });
  const controlModel = fakeClaude(
    envelope([met()], [reading('docs/maybe/notes.md'), reading('docs/stray/other.md')]),
  );
  assert.equal(await main([SLUG], { ...control.deps, spawn: controlModel.spawn }), 0);
  assert.match(
    controlModel.calls[0].prompt,
    /Unplanned paths: \["docs\/maybe\/notes.md","docs\/stray\/other.md"\]/,
  );
});

test('names and counts shards, includes committed reports and computes uncovered paths', async (t) => {
  const report = 'output/reports/proof.md';
  const fixture = repo(
    t,
    {
      'docs/guides/current/guide.md': 'Updated guide\n',
      'data/records/a.json': '"private record contents"',
      'data/derived/b.json': '"private derived contents"',
      'outside.md': 'Unplanned text',
      'output/reports/proof.md': 'Committed report evidence',
    },
    {
      plan: `${PLAN} See \`${report}\`.\n\n${PLAN_FILES}\n- \`${report}\` The report.`,
      baseFiles: { 'docs/session.md': 'Earlier session evidence' },
    },
  );
  fixture.write(report, 'uncommitted report');
  const unplanned = [{ path: 'outside.md', reading: 'Adds an unplanned document.' }];
  const model = fakeClaude(envelope([met({ answer: 'cannot tell from the branch' })], unplanned));
  assert.equal(
    await main([SLUG], {
      ...fixture.deps,
      spawn: model.spawn,
      readSession: (_root, slug, _paths, _tool, { refs }) => {
        assert.equal(slug, SLUG);
        assert.deepEqual(refs, [fixture.tip, fixture.base]);
        return { sf: 'docs/session.md', ref: fixture.base };
      },
    }),
    0,
    fixture.errors.join('\n'),
  );
  const [record] = fixture.records;
  assert.equal(record.shardChangeCount, 2);
  assert.equal(record.verdict, 'GAPS');
  assert.deepEqual(record.unplannedFiles, unplanned);
  const [{ prompt }] = model.calls;
  assert.match(
    prompt,
    /Changed shards \(2, names only\): \["data\/derived\/b.json","data\/records\/a.json"\]/,
  );
  assert.match(prompt, /Unplanned paths: \["outside.md"\]/);
  assert.match(prompt, /Committed report evidence/);
  assert.match(prompt, /Earlier session evidence/);
  assert.doesNotMatch(prompt, /private (record|derived) contents|uncommitted report/);
});

test('omits oversized file patches by name and includes small patches that fit', async (t) => {
  const fixture = repo(
    t,
    {
      'docs/guides/current/a.txt': 'LARGE_FRAGMENT\n'.repeat(20_000),
      'docs/guides/current/guide.md': 'Updated guide\n',
    },
    { plan: `${PLAN}\n\n${PLAN_FILES}` },
  );
  const model = fakeClaude(envelope([met()]));
  assert.equal(
    await main([SLUG], { ...fixture.deps, spawn: model.spawn }),
    0,
    fixture.errors.join('\n'),
  );
  assert.match(
    model.calls[0].prompt,
    /Diff truncated\. Omitted files: \["docs\/guides\/current\/a.txt"\]/,
  );
  assert.match(model.calls[0].prompt, /\+Updated guide/);
  assert.doesNotMatch(model.calls[0].prompt, /LARGE_FRAGMENT/);
});

test('invalid evidence triggers a retry with the error; a second incomplete answer writes no record', async (t) => {
  const fixture = repo(
    t,
    { 'docs/guides/current/guide.md': 'Updated guide\n' },
    { plan: `${PLAN}\n\n${PLAN_FILES}` },
  );
  const model = fakeClaude(envelope([met({ evidence: ' ' })]), envelope([]));
  assert.equal(await main([SLUG], { ...fixture.deps, spawn: model.spawn }), 1);
  assert.equal(model.calls.length, 2);
  assert.match(
    model.calls[1].prompt,
    /previous answer failed validation:.*needs non-empty evidence/,
  );
  assert.deepEqual(fixture.records, []);
  assert.equal(fixture.errors.length, 1);
  assert.match(
    fixture.errors[0],
    /^acceptance-check: answer failed validation twice: acceptanceLines is missing/,
  );
});

test('replay writes the answer, attempts and raw evidence to --out without touching the store', async (t) => {
  const fixture = repo(t, { 'docs/guides/current/guide.md': 'Updated guide\n' });
  const replayFile = join(fixture.cwd, 'historical.md');
  // Replay bases can be the other parent of a merge, and must be diffed directly.
  fixture.run('checkout', '-qb', 'other-parent', fixture.base);
  fixture.write('docs/guides/current/base-only.md', 'File on the other parent\n');
  fixture.run('add', '.');
  fixture.run('commit', '-qm', 'other parent');
  const base = fixture.run('rev-parse', 'HEAD').trim();
  writeFileSync(replayFile, `${PLAN}\n\n${PLAN_FILES}`);
  const reply = envelope([met()]);
  const model = fakeClaude(envelope([met(), met()]), reply);
  assert.equal(
    await main(
      [
        '--plan',
        ID,
        '--tip',
        fixture.tip,
        '--base',
        base,
        '--plan-text-file',
        replayFile,
        '--no-record',
        '--out',
        fixture.out,
      ],
      {
        ...fixture.deps,
        spawn: model.spawn,
        readPlans: () => assert.fail('replay should use the supplied plan text'),
        patchIdFor: () => assert.fail('read-only replay should not compute a record key'),
      },
    ),
    0,
    fixture.errors.join('\n'),
  );
  assert.deepEqual(fixture.records, []);
  const answer = JSON.parse(readFileSync(join(fixture.out, 'answer.json'), 'utf8'));
  assert.equal(answer.verdict, 'ALL-MET');
  assert.equal(answer.base, base);
  assert.deepEqual(
    answer.promptSizes.map(({ bytes }) => bytes),
    model.calls.map(({ prompt }) => Buffer.byteLength(prompt)),
  );
  assert.ok(!model.calls[1].args.includes('--resume'));
  assert.ok(model.calls[1].prompt.includes(PLAN));
  assert.deepEqual(
    answer.attempts,
    Array.from({ length: 2 }, () => ({ ...USAGE, total_cost_usd: 0.013 })),
  );
  assert.match(fixture.logs.join('\n'), /Claude attempt 2 usage .*"total_cost_usd":0.013/);
  assert.match(
    readFileSync(join(fixture.out, 'prompt-1.txt'), 'utf8'),
    /-File on the other parent/,
  );
  assert.match(readFileSync(join(fixture.out, 'prompt-2.txt'), 'utf8'), /acceptanceLines repeats/);
  assert.deepEqual(JSON.parse(readFileSync(join(fixture.out, 'raw-2.json'), 'utf8')), reply);
});

test('batch uses claim member order in labels and fingerprint, and records once under its slug', async (t) => {
  const slug = 'batch-acceptance';
  const fixture = repo(t, { 'docs/guides/current/guide.md': 'Updated guide\n' }, { slug });
  const first = `${PLAN}\n\n${PLAN_FILES}`;
  const second = '## Acceptance\nA1. Guidance is present.';
  const model = fakeClaude(
    envelope([met({ planId: '7540', label: '7540:A1' }), met({ label: '7531:A1' })]),
  );
  assert.equal(
    await main([slug], {
      ...fixture.deps,
      spawn: model.spawn,
      readMembers: (_root, found) => {
        assert.equal(found, slug);
        return ['7531', '7540'];
      },
      readPlans: () => ({ readPlan: (id) => ({ text: id === ID ? first : second }) }),
    }),
    0,
    fixture.errors.join('\n'),
  );
  const [record] = fixture.records;
  assert.equal(fixture.records.length, 1);
  assert.equal(record.planId, slug);
  assert.deepEqual(
    record.acceptanceLines.map(({ label }) => label),
    ['7531:A1', '7540:A1'],
  );
  assert.equal(record.contentFingerprint, acceptanceSectionFingerprint([first, second]).hash);
  assert.match(model.calls[0].prompt, /"label":"7540:A1","planId":"7540"/);
});

test('no acceptance lines produce a written and printed outcome without a model call', async (t) => {
  const fixture = repo(
    t,
    { 'docs/guides/current/guide.md': 'Updated guide\n' },
    { plan: PLAN_FILES },
  );
  assert.equal(
    await main([SLUG, '--out', fixture.out], {
      ...fixture.deps,
      spawn: () => assert.fail('no model call expected'),
    }),
    0,
    fixture.errors.join('\n'),
  );
  const [record] = fixture.records;
  assert.equal(record.verdict, 'NOTHING-TO-COMPARE');
  assert.deepEqual(record.acceptanceLines, []);
  assert.match(fixture.logs.join('\n'), /nothing to compare against/);
  assert.ok(existsSync(join(fixture.out, 'answer.json')));
  assert.ok(!existsSync(join(fixture.out, 'raw-1.json')));
});

test('an unreadable commit returns a one-line error before any model or record call', async (t) => {
  const fixture = repo(t, { 'docs/guides/current/guide.md': 'Updated guide\n' });
  assert.equal(
    await main(
      [
        '--plan',
        ID,
        '--tip',
        'missing-ref',
        '--base',
        fixture.base,
        '--no-record',
        '--out',
        fixture.out,
      ],
      {
        ...fixture.deps,
        spawn: () => assert.fail('invalid input should prevent a model call'),
      },
    ),
    1,
  );
  assert.deepEqual(fixture.records, []);
  assert.equal(fixture.errors.length, 1);
  assert.match(
    fixture.errors[0],
    /^acceptance-check: could not resolve commit missing-ref: [^\n]+$/,
  );
  assert.ok(!existsSync(fixture.out));
});

test('report excerpts share 64 KiB and all other named reports are path-only', async (t) => {
  const included = 'output/reports/a.md';
  const tooLarge = 'output/reports/b.md';
  const unchanged = 'output/reports/earlier.md';
  const deleted = 'output/reports/deleted.md';
  const fixture = repo(
    t,
    { [included]: 'é'.repeat(20_000), [tooLarge]: 'OVER_BUDGET\n'.repeat(3000) },
    {
      baseFiles: { [unchanged]: 'EARLIER_BODY', [deleted]: 'DELETED_BODY' },
      plan: `${PLAN}\n## Notes\n${[included, tooLarge, unchanged, deleted].join('\n')}
${PLAN_FILES}\n- \`output/reports/\` Report evidence.`,
    },
  );
  fixture.run('rm', '--', deleted);
  fixture.run('commit', '-qm', 'remove report');
  const tip = fixture.run('rev-parse', 'HEAD').trim();
  const model = fakeClaude(
    envelope(
      [met()],
      [included, tooLarge, deleted].map((path) => ({ path, reading: 'Changes report.' })),
    ),
  );
  assert.equal(
    await main([SLUG], { ...fixture.deps, spawn: model.spawn }),
    0,
    fixture.errors.join('\n'),
  );
  const [{ prompt }] = model.calls;
  assert.match(prompt, /é{100}/u);
  assert.ok(!/OVER_BUDGET|EARLIER_BODY|DELETED_BODY/.test(prompt));
  assert.match(prompt, new RegExp(`git show ${tip}:<path>`));
  assert.ok(prompt.includes(JSON.stringify([tooLarge, deleted, unchanged])));
});

test('at 40 unplanned paths readings stay individual and at 41 they group by parent', async (t) => {
  const paths = Array.from({ length: 39 }, (_, i) => `cache/render/${i}.txt`);
  paths.push('root.txt');
  const fixture = repo(t, Object.fromEntries(paths.map((path) => [path, 'changed'])));
  const individual = paths.map((path) => ({ path, reading: 'Adds a file.' }));
  const first = fakeClaude(envelope([met()], individual));
  assert.equal(
    await main([SLUG], { ...fixture.deps, spawn: first.spawn }),
    0,
    fixture.errors.join('\n'),
  );
  fixture.write('cache/checks/new.txt', 'changed');
  fixture.write('data/records/ignored.json', '"SHARD_CONTENT"');
  fixture.run('add', '.');
  fixture.run('commit', '-qm', 'cross threshold');
  const grouped = [
    { path: 'cache/checks/', reading: '1 file: Adds a check.' },
    { path: 'cache/render/', reading: '39 files: Adds render outputs.' },
    { path: './', reading: '1 file: Adds a root file.' },
  ];
  const model = fakeClaude(
    envelope(
      [met()],
      grouped.map((row) =>
        row.path === 'cache/render/' ? { ...row, reading: 'Missing count.' } : row,
      ),
    ),
    envelope([met()], grouped),
  );
  assert.equal(
    await main([SLUG], { ...fixture.deps, spawn: model.spawn }),
    0,
    fixture.errors.join('\n'),
  );
  assert.match(model.calls[0].prompt, /"path":"cache\/render\/","fileCount":39/);
  assert.match(model.calls[1].prompt, /cache\/render\/ needs a reading starting with "39 files:"/);
  assert.deepEqual(fixture.records[1].unplannedFiles, grouped);
  assert.equal(fixture.records[1].shardChangeCount, 1);
});

test('total UTF-8 limit cuts the largest optional sections and preserves acceptance and instructions', async (t) => {
  const fixture = repo(
    t,
    { 'guide.md': 'Proof' },
    {
      baseFiles: { 'docs/session.md': 'SESSION_MARKER'.repeat(31_000) },
      plan: `${PLAN}\nAcceptance explanation stays.\n## Background\n${'å'.repeat(210_000)}\n## Small section\nThis stays.`,
    },
  );
  const model = fakeClaude(envelope([met()], GUIDE_READING));
  assert.equal(
    await main([SLUG], {
      ...fixture.deps,
      spawn: model.spawn,
      readSession: () => ({ sf: 'docs/session.md', ref: fixture.base }),
    }),
    0,
    fixture.errors.join('\n'),
  );
  const [{ prompt }] = model.calls;
  assert.ok(Buffer.byteLength(prompt) <= 400 * 1024);
  assert.match(prompt, /Omitted.*docs\/session\.md/);
  assert.match(prompt, /Omitted.*Background/);
  assert.match(prompt, /Acceptance explanation stays/);
  assert.match(prompt, /This stays/);
  assert.match(prompt, /Independently compare/);
  assert.ok(!/SESSION_MARKER|å{100}/u.test(prompt));
});

test('headless permissions cover the five Git read verbs and deny output modifiers', async (t) => {
  const fixture = repo(t, { 'guide.md': 'Proof' });
  const model = fakeClaude(envelope([met()], GUIDE_READING));
  assert.equal(
    await main([SLUG], { ...fixture.deps, spawn: model.spawn }),
    0,
    fixture.errors.join('\n'),
  );
  const [{ args }] = model.calls;
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'dontAsk');
  const allowed = args.slice(args.indexOf('--allowedTools') + 1, args.indexOf('--disallowedTools'));
  for (const verb of ['show', 'log', 'diff', 'ls-tree', 'grep']) {
    assert.ok(allowed.includes(`Bash(git ${verb}:*)`), verb);
  }
  const denied = args.slice(args.indexOf('--disallowedTools') + 1);
  for (const rule of ['--output*', '--ext-diff*', '--textconv*', '>*']) {
    assert.ok(denied.includes(`Bash(git *${rule})`), rule);
  }
});

test('the prompt requires a JSON-only final message even for criteria without enough evidence', async (t) => {
  const fixture = repo(t, { 'guide.md': 'Proof' });
  const model = fakeClaude(envelope([met()], GUIDE_READING));
  assert.equal(
    await main([SLUG], { ...fixture.deps, spawn: model.spawn }),
    0,
    fixture.errors.join('\n'),
  );
  assert.match(model.calls[0].prompt, /final message is only the JSON object/i);
  assert.match(model.calls[0].prompt, /cannot tell from the branch.*reason as its evidence/i);
});

test('the prompt treats records kept outside the branch as unjudgeable', async (t) => {
  const fixture = repo(t, { 'guide.md': 'Proof' });
  const model = fakeClaude(envelope([met()], GUIDE_READING));
  assert.equal(
    await main([SLUG], { ...fixture.deps, spawn: model.spawn }),
    0,
    fixture.errors.join('\n'),
  );
  assert.match(model.calls[0].prompt, /Records kept outside the branch are not visible here/);
});

test('a validation retry resumes with only a correction and records bytes for both attempts', async (t) => {
  const fixture = repo(t, { 'guide.md': 'Proof' });
  const sessionId = 'c49ea942-fd90-42b6-a80a-de02ccfe4720';
  const model = fakeClaude(
    { ...envelope([]), session_id: sessionId },
    envelope([met()], GUIDE_READING),
  );
  assert.equal(
    await main([SLUG, '--out', fixture.out], { ...fixture.deps, spawn: model.spawn }),
    0,
    fixture.errors.join('\n'),
  );
  const [first, second] = model.calls;
  assert.ok(!first.args.includes('--no-session-persistence'));
  assert.equal(second.args[second.args.indexOf('--resume') + 1], sessionId);
  assert.match(second.prompt, /acceptanceLines is missing/);
  assert.match(second.prompt, /complete corrected JSON/);
  assert.ok(!second.prompt.includes(PLAN));
  const { promptSizes } = JSON.parse(readFileSync(join(fixture.out, 'answer.json'), 'utf8'));
  assert.deepEqual(
    promptSizes.map(({ bytes }) => bytes),
    model.calls.map(({ prompt }) => Buffer.byteLength(prompt)),
  );
  assert.ok(promptSizes[0].sections.instructions > 0);
  for (const { bytes, sections } of promptSizes) {
    assert.equal(
      Object.values(sections).reduce((sum, size) => sum + size, 0),
      bytes,
    );
  }
  assert.deepEqual(
    JSON.parse(readFileSync(join(fixture.out, 'prompt-sizes.json'), 'utf8')),
    promptSizes,
  );
  assert.deepEqual(promptSizes[1].sections, { correction: Buffer.byteLength(second.prompt) });
  for (const summary of promptSizes) {
    assert.ok(fixture.logs.some((line) => line.includes(JSON.stringify(summary))));
  }
});

/** A main checkout on `master` plus one linked work copy, the shape every land and drain runs in. */
function linkedRepo(
  t,
  { slug = SLUG, branch = `worktree-${slug}`, folder = slug, commit = true, plan } = {},
) {
  const parent = mkdtempSync(join(tmpdir(), 'acceptance-linked-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const mainCheckout = join(parent, 'main');
  const copyFolder = join(parent, 'copies', folder);
  mkdirSync(mainCheckout);
  const inMain = (...args) => git(mainCheckout, args, { timeout: 10_000 });
  const inCopy = (...args) => git(copyFolder, args, { timeout: 10_000 });
  inMain('init', '-q', '-b', 'master');
  inMain('config', 'user.name', 'Acceptance Test');
  inMain('config', 'user.email', 'acceptance@example.invalid');
  inMain('config', 'core.hooksPath', join(parent, 'no-hooks'));
  writeFileSync(
    join(mainCheckout, 'coord.config.json'),
    JSON.stringify({ seedShardDir: 'data/records', derivedShardDirs: ['data/derived'] }),
  );
  inMain('add', '.');
  inMain('commit', '-qm', 'base');
  inMain('update-ref', 'refs/remotes/origin/master', 'HEAD');
  inMain('worktree', 'add', '-q', '-b', branch, copyFolder);
  // Git's own spelling of the path, which is what the tool prints on every platform.
  const workCopy = inCopy('rev-parse', '--show-toplevel').trim();
  if (commit) {
    writeFileSync(join(workCopy, 'guide.md'), 'Updated guide\n');
    inCopy('add', '.');
    inCopy('commit', '-qm', 'subject');
  }
  const errors = [];
  const logs = [];
  const records = [];
  const text = plan ?? PLAN;
  // `main` turns a throwing stand-in into exit 1, so refusal tests count these starts instead.
  const model = fakeClaude(envelope([met()], GUIDE_READING));
  const deps = {
    cwd: mainCheckout,
    env: { COORD_SESSION_ID: 'test-session' },
    readPlans: () => ({ readPlan: (id) => (id === ID ? { text } : null) }),
    spawn: model.spawn,
    fail: (line) => errors.push(line),
    log: (line) => logs.push(line),
    writeRecord: (_root, record) => records.push(record),
  };
  return { mainCheckout, workCopy, inMain, inCopy, deps, errors, logs, records, model };
}

async function assertRefused(fixture, slug, expected) {
  assert.equal(await main([slug], fixture.deps), 1);
  assert.deepEqual(fixture.errors, [expected]);
  assert.equal(fixture.model.calls.length, 0);
  assert.deepEqual(fixture.records, []);
}

test('8307 A1: started from the main checkout it judges the linked work copy and prints its path', async (t) => {
  const fixture = linkedRepo(t);
  assert.equal(await main([SLUG], fixture.deps), 0, fixture.errors.join('\n'));
  assert.equal(fixture.records.length, 1);
  assert.equal(fixture.records[0].tip, fixture.inCopy('rev-parse', 'HEAD').trim());
  assert.equal(fixture.records[0].base, fixture.inMain('rev-parse', 'HEAD').trim());
  assert.equal(fixture.model.calls[0].options.cwd, fixture.workCopy);
  assert.ok(fixture.logs.some((line) => line.includes(fixture.workCopy)));
});

test('8307 A1: started from the work copy it judges the same commit without naming a path', async (t) => {
  const fixture = linkedRepo(t);
  assert.equal(
    await main([SLUG], { ...fixture.deps, cwd: fixture.workCopy }),
    0,
    fixture.errors.join('\n'),
  );
  assert.equal(fixture.records[0].tip, fixture.inCopy('rev-parse', 'HEAD').trim());
  assert.ok(!fixture.logs.some((line) => line.includes(fixture.workCopy)));
});

test('8307 A2: a branch with no change stops before the model and leaves the record alone', async (t) => {
  const empty = `acceptance-check: nothing on worktree-${SLUG} to compare with origin/master`;
  await assertRefused(linkedRepo(t, { commit: false }), SLUG, empty);
  // A plan without acceptance lines used to file NOTHING-TO-COMPARE here.
  await assertRefused(linkedRepo(t, { commit: false, plan: PLAN_FILES }), SLUG, empty);

  const uncommitted = linkedRepo(t, { commit: false });
  writeFileSync(join(uncommitted.workCopy, 'forgotten.md'), 'Not committed\n');
  await assertRefused(
    uncommitted,
    SLUG,
    `${empty}; ${uncommitted.workCopy} has uncommitted changes`,
  );
});

test('8307 A2: a branch that changes only data shards is not empty', async (t) => {
  const fixture = linkedRepo(t, { commit: false, plan: PLAN_FILES });
  mkdirSync(join(fixture.workCopy, 'data/records'), { recursive: true });
  writeFileSync(join(fixture.workCopy, 'data/records/a.json'), '"changed"');
  fixture.inCopy('add', '.');
  fixture.inCopy('commit', '-qm', 'data only');
  assert.equal(await main([SLUG], fixture.deps), 0, fixture.errors.join('\n'));
  assert.equal(fixture.records[0].shardChangeCount, 1);
});

test('8307 A3: no work copy, a detached one and another plan’s branch are each refused in one line', async (t) => {
  const missing = `acceptance-check: no work copy has the branch worktree-${SLUG} checked out`;
  await assertRefused(linkedRepo(t, { slug: '7540-other' }), SLUG, missing);
  await assertRefused(linkedRepo(t, { branch: 'worktree-7540-other' }), SLUG, missing);

  const detached = linkedRepo(t);
  detached.inCopy('checkout', '-q', '--detach');
  await assertRefused(detached, SLUG, `${missing}; ${detached.workCopy} is on a detached HEAD`);

  const gone = linkedRepo(t);
  rmSync(gone.workCopy, { recursive: true, force: true });
  await assertRefused(gone, SLUG, `${missing}; the folder ${gone.workCopy} is gone`);
});

test('8307 A3: a folder name that fits two work copies is refused, and the full slug still works', async (t) => {
  const folder = `${ID}-shared-start`;
  const fixture = linkedRepo(t, { slug: `${folder}-first`, folder });
  const second = join(fixture.mainCheckout, '..', 'elsewhere', folder);
  fixture.inMain('worktree', 'add', '-q', '-b', `worktree-${folder}-second`, second);
  await assertRefused(
    fixture,
    folder,
    `acceptance-check: the folder name ${folder} fits worktree-${folder}-first and worktree-${folder}-second; give the full slug`,
  );
  fixture.errors.length = 0;
  assert.equal(await main([`${folder}-first`], fixture.deps), 0, fixture.errors.join('\n'));
  // A registration whose folder is gone is no second candidate.
  rmSync(second, { recursive: true, force: true });
  const again = fakeClaude(envelope([met()], GUIDE_READING));
  assert.equal(
    await main([folder], { ...fixture.deps, spawn: again.spawn }),
    0,
    fixture.errors.join('\n'),
  );
  const tip = fixture.inCopy('rev-parse', 'HEAD').trim();
  assert.deepEqual(
    fixture.records.map((record) => record.tip),
    [tip, tip],
  );
});

test('8307 A4: a replay never looks up work copies and an empty replay still answers', async (t) => {
  const fixture = linkedRepo(t, { plan: PLAN_FILES });
  const gitCalls = [];
  const head = fixture.inMain('rev-parse', 'HEAD').trim();
  assert.equal(
    await main(['--plan', ID, '--tip', head, '--base', head, '--no-record', '--out', 'out'], {
      ...fixture.deps,
      runGit: (cwd, args, opts) => {
        gitCalls.push(args);
        return git(cwd, args, opts);
      },
    }),
    0,
    fixture.errors.join('\n'),
  );
  assert.ok(gitCalls.length > 0);
  assert.ok(!gitCalls.some(([verb]) => verb === 'worktree'));
  assert.ok(existsSync(join(fixture.mainCheckout, 'out', 'answer.json')));
});

test('8307 A5: a batch is found by slug or shortened folder name and filed under the full slug', async (t) => {
  const slug = 'batch-2026-12-22-acceptance-check-finds-its-work-copy';
  const folder = truncateDirBasename(slug, { maxLen: MAX_PATH_HEADROOM_DIR_SLUG });
  assert.notEqual(folder, slug);
  for (const given of [slug, folder]) {
    const fixture = linkedRepo(t, { slug, folder });
    const membersFor = [];
    fixture.model = fakeClaude(envelope([met({ label: `${ID}:A1` })], GUIDE_READING));
    assert.equal(
      await main([given], {
        ...fixture.deps,
        spawn: fixture.model.spawn,
        readMembers: (_root, found) => {
          membersFor.push(found);
          return [ID];
        },
      }),
      0,
      fixture.errors.join('\n'),
    );
    assert.deepEqual(membersFor, [slug]);
    assert.equal(fixture.records[0].planId, slug);
    assert.equal(fixture.records[0].tip, fixture.inCopy('rev-parse', 'HEAD').trim());
  }
});
