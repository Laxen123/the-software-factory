import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
// scripts/coord/epics-view.test.mjs (plan 6858 tasks 7 and 8).
// New test file justification: the name-paired test of the genuinely new module epics-view.mjs.
// Every case drives the module's front door, main(argv, { repoDir, out, err, readHolders }), against
// a throwaway fixture repo (a bare origin and one clone holding plans in lane folders and epic
// files on master); nothing touches the real plan store, claims or origin. The fixtures use the
// plan store's legacy source (plans read from master's tree); one case seeds a real plans ref.
import { test } from 'node:test';
import { EPIC_FOLDER as EPICS } from './epic-file.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { main } from './epics-view.mjs';
import { main as claimMain } from './epic-claim.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';
import { makeNoRepoRoot } from '../test-helpers/no-repo-root.mjs';
import { makeIsolatedRepo, seedPlanStore } from '../test-helpers/isolated-plan-repo.mjs';

const mkdtempSync = trackedMkdtempSync();
const PLANS = 'docs/superpowers/plans';

// --- fixture builders -------------------------------------------------------------------------

function planBody({
  title,
  epic,
  epicStep,
  market,
  foldedInto,
  status,
  blockedBy,
  legacyNote,
  files,
  mayChange,
  note,
}) {
  const fm = ['---', `summary: ${title}`];
  if (epic !== undefined) fm.push(`epic: ${epic}`);
  if (epicStep !== undefined) fm.push(`epicStep: ${epicStep}`);
  if (market) fm.push(`market: ${market}`);
  if (foldedInto) fm.push(`foldedInto: ${foldedInto}`);
  fm.push('---', '', `# ${title}`, '');
  if (status) fm.push(`**Status:** ${status}`, '');
  if (blockedBy) fm.push(`**Blocked-by:** ${blockedBy}`, '');
  // Keep the retired heading as fixture data.
  if (legacyNote) fm.push("## For the epic's " + 'orchestrator', '', legacyNote, '');
  if (note) fm.push(note, '');
  if (files) fm.push('## Files this plan changes', '', ...files.map((f) => `- \`${f}\``), '');
  if (mayChange)
    fm.push('## Files this plan may change', '', ...mayChange.map((f) => `- \`${f}\``), '');
  return `${fm.join('\n')}\n`;
}

const SHIPPED = '✅ COMPLETED on 2026-11-01';
const plan = (lane, id, opts = {}) => ({
  path: `${PLANS}/${lane}/${id}-Fixture-task-${id}.md`,
  text: planBody({ ...opts, title: `task-${id}` }),
});

const DEFAULT_STEPS = ['1 | first | -', '2 | second | 1', '3 | prove it | 2'];
function epicText({
  slug,
  status = 'open',
  steps = DEFAULT_STEPS,
  drop = [],
  extraKey = null,
  fmEpic = slug,
  omitDoneWhen = false,
  unclosed = false,
  noFrontmatter = false,
}) {
  if (noFrontmatter) return `Just some text, no frontmatter.\n`;
  const fm = {
    epic: fmEpic,
    title: `Title of ${slug}`,
    summary: `Summary of ${slug}`,
    status,
    opened: '2026-11-28',
  };
  for (const k of drop) delete fm[k];
  const lines = ['---', ...Object.entries(fm).map(([k, v]) => `${k}: ${v}`)];
  if (extraKey) lines.push(extraKey);
  lines.push('---', '', `# ${slug}`, '', '## Goal', '', 'Reach the goal.', '');
  if (!omitDoneWhen) lines.push('## Done when', '', '- the thing is measured', '');
  lines.push('## Order of work', '');
  if (steps === null) lines.push('There is no block here.');
  else lines.push('```steps', ...steps, ...(unclosed ? [] : ['```']));
  lines.push(
    '',
    '## Next',
    '',
    `Next step for ${slug}.`,
    '',
    '## Log',
    '',
    '- 2026-11-28 opened',
    '',
  );
  return lines.join('\n');
}

function makeRepo({ config, files }) {
  const origin = mkdtempSync(join(tmpdir(), 'epicsview-origin-'));
  execFileSync('git', ['init', '--bare', '-q', '-b', 'master', origin]);
  const dir = mkdtempSync(join(tmpdir(), 'epicsview-work-'));
  const g = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
  g('init', '-q', '-b', 'master');
  g('config', 'user.email', 't@t.t');
  g('config', 'user.name', 'T');
  g('config', 'commit.gpgsign', 'false');
  g('config', 'core.autocrlf', 'false');
  g('remote', 'add', 'origin', origin);
  const write = (rel, text) => {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  };
  write('coord.config.json', `${JSON.stringify(config ?? {}, null, 2)}\n`);
  for (const f of files) write(f.path, f.text);
  const publish = (msg) => {
    g('add', '-A');
    g('commit', '-qm', msg);
    g('push', '-q', 'origin', 'master');
  };
  publish('fixture');
  return { dir, origin, g, write, publish };
}

function run(repo, argv, extra = {}) {
  const out = [];
  const err = [];
  const code = main(argv, {
    repoDir: repo.dir,
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    sessionId: null,
    ...extra,
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}
const runJson = (repo, argv = [], extra = {}) => {
  const r = run(repo, [...argv, '--json'], extra);
  assert.equal(r.code, 0, r.err);
  return JSON.parse(r.out);
};

const CONFIG = {
  sharedSurfaces: [{ name: 'prompts', prefixes: ['lib/app/src/prompts/'], rule: 'docs/rule.md' }],
  land: { overlapIgnorePaths: ['ignored/'] },
};

// Two epics (alpha open, beta parked) with tasks in every lane and the three archive kinds.
function fixtureTwoEpics() {
  const files = [
    { path: `${EPICS}/alpha.md`, text: epicText({ slug: 'alpha' }) },
    {
      path: `${EPICS}/beta.md`,
      text: epicText({ slug: 'beta', status: 'parked', steps: ['1 | only | -'] }),
    },
    plan('archive', 6001, {
      epic: 'alpha',
      epicStep: 1,
      status: SHIPPED,
      files: ['lib/app/core.mjs'],
    }),
    plan('archive', 6002, { epic: 'alpha', epicStep: 1, status: 'SUPERSEDED' }),
    plan('archive', 6003, { epic: 'alpha', epicStep: 2, status: SHIPPED, foldedInto: '6004' }),
    plan('in-progress', 6004, {
      epic: 'alpha',
      epicStep: 2,
      market: '[GB]',
      files: ['lib/app/src/prompts/a.md', 'lib/other/shared.md', 'ignored/shared.txt'],
    }),
    plan('ready', 6005, {
      epic: 'alpha',
      epicStep: 2,
      files: ['lib/app/src/', 'lib/other/shared.md', 'ignored/shared.txt'],
    }),
    plan('pending-approval', 6006, {
      epic: 'alpha',
      epicStep: 3,
      legacyNote: 'The step this fits is unclear.',
    }),
    plan('waiting-blocked', 6007, {
      epic: 'alpha',
      epicStep: 3,
      blockedBy: 'plan 6004',
      files: ['lib/app/only-seven.md'],
    }),
    plan('parked', 6008, { epic: 'alpha', epicStep: 3 }),
    plan('waiting-operator', 6009, {
      epic: 'alpha',
      epicStep: 3,
      blockedBy: 'operator approval',
    }),
    plan('waiting-grill', 6010, { epic: 'alpha', epicStep: 3 }),
    plan('ready', 6101, { epic: 'beta', epicStep: 1, files: ['lib/beta/x.mjs'] }),
    plan('pending-approval', 6102, { epic: 'beta', epicStep: 1 }),
    plan('ready', 6201, { epic: 'none', files: ['lib/app/core.mjs'] }),
    plan('waiting-operator', 6202, { epic: 'none' }),
    plan('ready', 6301, { files: ['lib/c.mjs'] }),
    plan('parked', 6302, {}),
  ];
  return makeRepo({ config: CONFIG, files });
}

// The task states the view reports, in print order, read off the JSON output (pinned in one case below).
const countsOf = (e) => ({ ...e.counts });
// The counts line the text overview prints under an epic's heading line.
function textCounts(out, slug) {
  const lines = out.split('\n');
  const at = lines.findIndex((l) => l.startsWith(`  ${slug}: `));
  assert.ok(at >= 0, `no row for ${slug} in:\n${out}`);
  const m = /^ {4}tasks (\d+): (.*)$/.exec(lines[at + 1]);
  assert.ok(m, `no counts line under ${slug}: ${lines[at + 1]}`);
  const counts = {};
  for (const part of m[2].split(' | ')) {
    const [state, n] = part.split(' ');
    counts[state] = Number(n);
  }
  return { total: Number(m[1]), counts };
}

// --- the two-epic fixture ---------------------------------------------------------------------

test('overview: one row for the open epic, one line for the parked epic, then the plain counts', () => {
  const repo = fixtureTwoEpics();
  const r = run(repo, []);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^master [0-9a-f]{7} \| plans [0-9a-f]{7}$/m);
  assert.match(r.out, /OPEN EPICS \(1\)/);
  const { total, counts } = textCounts(r.out, 'alpha');
  assert.equal(total, 9, 'a folded task is left out of the total');
  assert.deepEqual(counts, {
    landed: 1,
    building: 1,
    ready: 1,
    waiting: 3,
    unreviewed: 1,
    drafting: 0,
    parked: 1,
    closed: 1,
    folded: 1,
  });
  assert.match(
    r.out,
    /at step 2 of 3 \(second\) \| waiting for the operator 2 \| holder: not held/,
  );
  assert.match(
    r.out,
    /EPICS NOT OPEN \(1\)\n {2}beta: Title of beta \| parked \| tasks 2 \(2 not archived\)/,
  );
  assert.doesNotMatch(r.out, /^ {2}beta: .*\n {4}tasks/m, 'a parked epic gets one line, no row');
  assert.match(r.out, /^Stand-alone plans \(epic: none\): 2$/m);
  assert.match(r.out, /^Plans with no usable epic: key: 2$/m);
});

test('moving one plan between two lanes changes exactly those two counts', () => {
  const repo = fixtureTwoEpics();
  const before = countsOf(runJson(repo).epics[0]);
  repo.g(
    'mv',
    `${PLANS}/ready/6005-Fixture-task-6005.md`,
    `${PLANS}/in-progress/6005-Fixture-task-6005.md`,
  );
  repo.publish('move 6005 into in-progress');
  const after = countsOf(runJson(repo).epics[0]);
  assert.deepEqual(
    Object.keys(before),
    [
      'landed',
      'building',
      'ready',
      'waiting',
      'unreviewed',
      'drafting',
      'parked',
      'closed',
      'folded',
    ],
    'the view reports these nine task states, in this order',
  );
  const changed = Object.keys(before).filter((s) => before[s] !== after[s]);
  assert.deepEqual(changed.sort(), ['building', 'ready']);
  assert.equal(after.building, before.building + 1);
  assert.equal(after.ready, before.ready - 1);
});

test('<slug>: the operator queue first, each step with its tasks and their state', () => {
  const repo = fixtureTwoEpics();
  const r = run(repo, ['alpha']);
  assert.equal(r.code, 0, r.err);
  const queueAt = r.out.indexOf('WAITING FOR THE OPERATOR (2)');
  const stepsAt = r.out.indexOf('STEPS (3)');
  assert.ok(queueAt >= 0 && queueAt < stepsAt, 'the queue is listed before the steps');
  const queue = r.out.slice(queueAt, stepsAt);
  assert.match(queue, /6009 .*\[waiting in waiting-operator: operator approval\]/);
  assert.match(queue, /6010 .*\[waiting in waiting-grill\]/);
  assert.doesNotMatch(queue, /6006|6007/);
  assert.match(r.out.slice(stepsAt), /6006 .*\[unreviewed\]/);
  assert.doesNotMatch(r.out, /The step this fits is unclear/);
  assert.match(
    r.out,
    /step 1: first \| landed \| needs -\n\s+6001 .*\[landed\]\n\s+6002 .*\[closed without landing\]/,
  );
  assert.match(
    r.out,
    /step 2: second \| not landed \| needs 1\n\s+6003 .*\[folded into 6004\]\n\s+6004 .*\[building\]\n\s+6005 .*\[ready\]/,
  );
  assert.match(r.out, /step 3: prove it \(proof step\) \| not landed \| needs 2/);
  assert.match(r.out, /6007 .*\[waiting in waiting-blocked: plan 6004\]/);
  assert.match(r.out, /6008 .*\[parked\]/);
  assert.match(r.out, /Done when:\n {2}- the thing is measured/);
  assert.match(r.out, /Next:\n {2}Next step for alpha\./);
  // The files two open tasks both name: the ignored path is never printed.
  assert.match(r.out, /lib\/other\/shared\.md: plans 6004, 6005/);
  assert.doesNotMatch(r.out, /ignored\/shared\.txt/);
});

test('the tasks of a parked epic give one aggregated warning line, not one per task', () => {
  const repo = fixtureTwoEpics();
  const w = runJson(repo).warnings.filter((x) => x.kind === 'epic-not-open');
  assert.equal(w.length, 1);
  assert.equal(w[0].epic, 'beta');
  assert.match(w[0].text, /epic "beta" is parked, and 2 of its tasks are not archived: 6101, 6102/);
  assert.match(
    run(repo, ['beta']).out,
    /6101 .*\[ready\]\n\s+6102 .*\[unreviewed\]/,
    '<slug> lists the tasks',
  );
});

test('--json prints the data the text mode prints, with the documented shape', () => {
  const repo = fixtureTwoEpics();
  const text = run(repo, []);
  const json = runJson(repo);
  assert.deepEqual(Object.keys(json).sort(), [
    'epics',
    'masterSha',
    'noKey',
    'parkedEpics',
    'plansSha',
    'standAlone',
    'warnings',
  ]);
  const { total, counts } = textCounts(text.out, 'alpha');
  assert.equal(json.epics.length, 1);
  assert.equal(json.epics[0].taskTotal, total);
  assert.deepEqual(json.epics[0].counts, counts);
  assert.deepEqual(json.epics[0].operatorQueue, ['6009', '6010']);
  assert.equal(Object.hasOwn(json.epics[0], 'orchestratorQueue'), false);
  assert.equal(json.epics[0].atStep.n, 2);
  assert.deepEqual(
    json.parkedEpics.map((e) => e.slug),
    ['beta'],
  );
  assert.equal(json.standAlone, 2);
  assert.equal(json.noKey, 2);
  assert.match(
    text.out,
    new RegExp(`master ${json.masterSha.slice(0, 7)} \\| plans ${json.plansSha.slice(0, 7)}`),
  );
});

// --- the shared-surface view ------------------------------------------------------------------

test('--files: a surface with a file entry and a folder entry, a shared file outside any surface, the no-list count', () => {
  const repo = fixtureTwoEpics();
  const r = run(repo, ['--files']);
  assert.equal(r.code, 0, r.err);
  const surface = r.out.split('\n\n').find((b) => b.startsWith('SHARED SURFACE: prompts'));
  assert.ok(surface, r.out);
  assert.match(surface, /rule: docs\/rule\.md/);
  assert.match(
    surface,
    /6004 Fixture-task-6004 \| epic alpha \| market GB \| building/,
    'the file entry, with its market',
  );
  assert.match(
    surface,
    /6005 Fixture-task-6005 \| epic alpha \| market - \| ready/,
    'the folder entry that contains the prefix',
  );
  assert.doesNotMatch(surface, /6007|6101/);
  assert.match(
    r.out,
    /OTHER FILES TWO OR MORE OPEN PLANS NAME \(1\)\n {2}lib\/other\/shared\.md \| 6004 \(building\), 6005 \(ready\)\n/,
    'one line per shared file, the plans with their states on it',
  );
  assert.doesNotMatch(
    r.out,
    /lib\/other\/shared\.md\n/,
    'no separate per-plan lines under a shared file',
  );
  assert.doesNotMatch(
    r.out,
    /ignored\/shared\.txt/,
    'a file shared only under land.overlapIgnorePaths is not printed',
  );
  assert.doesNotMatch(
    r.out,
    /lib\/app\/src\/prompts\/a\.md\n/,
    'a file under a surface is not repeated below it',
  );
  // 13 open plans (parked included, archive not), seven with no files.
  assert.match(
    r.out,
    /^Open plans that list no files: 7 of 13 \(6006, 6008, 6009, 6010, 6102, 6202, 6302\)$/m,
  );

  // plan 6858 review: a plan that names the surface only in its text is shown apart, once.
  const prose = (id, files) =>
    `---\nsummary: task-${id}\n---\n\n# task-${id}\n\nThe wording lives in lib/app/src/prompts/b.md.\n${
      files ? `\n## Files this plan changes\n\n${files.map((f) => `- \`${f}\``).join('\n')}\n` : ''
    }`;
  repo.write(`${PLANS}/ready/6401-Fixture-task-6401.md`, prose(6401, null));
  repo.write(`${PLANS}/ready/6402-Fixture-task-6402.md`, prose(6402, ['lib/c2.mjs']));
  // review r2: a files section whose bullets are not backticked has no readable entry
  repo.write(
    `${PLANS}/ready/6403-Fixture-task-6403.md`,
    `---\nsummary: task-6403\n---\n\n# task-6403\n\nThe wording lives in lib/app/src/prompts/b.md.\n\n## Files this plan changes\n\n- lib/c3.mjs\n`,
  );
  repo.publish('text-only plans');
  const again = run(repo, ['--files']);
  assert.equal(again.code, 0, again.err);
  const block = again.out.split('\n\n').find((b) => b.startsWith('SHARED SURFACE: prompts'));
  const [listedPart, textPart] = block.split(/in their text only[^\n]*\n/);
  assert.ok(textPart, block);
  assert.match(textPart, /6401 .*\| no file list/);
  assert.match(textPart, /6402 .*\| not in its file list/);
  assert.match(textPart, /6403 .*\| its file list has no readable entry/);
  assert.doesNotMatch(textPart, /6004|6005/, 'a plan listed through its file list is not repeated');
  assert.match(listedPart, /6004 /);
  const json = runJson(repo, ['--files']);
  assert.deepEqual(
    json.surfaces[0].plans.map((p) => p.id),
    ['6004', '6005'],
  );
  assert.deepEqual(
    json.surfaces[0].textOnly.map((p) => [p.id, p.fileList]),
    [
      ['6401', 'none'],
      ['6402', 'other-files'],
      ['6403', 'no-readable-entry'],
    ],
  );
});

test('--files --json holds the same data, and the archive is not read', () => {
  const repo = fixtureTwoEpics();
  const json = runJson(repo, ['--files']);
  assert.deepEqual(
    json.surfaces[0].plans.map((p) => p.id),
    ['6004', '6005'],
  );
  assert.equal(json.surfaces[0].plans[0].market, 'GB');
  assert.deepEqual(
    json.sharedFiles.map((f) => f.path),
    ['lib/other/shared.md'],
  );
  assert.equal(json.noList.count, 7);
  assert.equal(json.openPlans, 13);
  const ids = new Set(json.surfaces.flatMap((s) => s.plans.map((p) => p.id)));
  assert.ok(!ids.has('6001'), 'an archived plan is never open');
});

test('--files takes its surfaces from the config overlay a caller passes', () => {
  const repo = fixtureTwoEpics();
  const json = runJson(repo, ['--files'], {
    cfgOverlay: {
      sharedSurfaces: [{ name: 'beta files', prefixes: ['lib/beta/'], rule: 'docs/other.md' }],
    },
  });
  assert.deepEqual(
    json.surfaces.map((s) => s.name),
    ['beta files'],
  );
  assert.deepEqual(
    json.surfaces[0].plans.map((p) => p.id),
    ['6101'],
  );
});

// --- warnings and the parser's problems -------------------------------------------------------

function fixtureWarnings() {
  const files = [
    {
      path: `${EPICS}/gamma.md`,
      text: epicText({ slug: 'gamma', steps: ['1 | one | -', '2 | two | 1'] }),
    },
    {
      path: `${EPICS}/delta.md`,
      text: epicText({ slug: 'delta', steps: ['1 | one | -', '2 | two | 1'] }),
    },
    { path: `${EPICS}/epsilon.md`, text: epicText({ slug: 'epsilon', steps: ['1 | only | -'] }) },
    {
      path: `${EPICS}/zeta.md`,
      text: epicText({ slug: 'zeta', steps: ['1 | one | -', '2 | two | 1'] }),
    },
    {
      path: `${EPICS}/theta.md`,
      text: epicText({ slug: 'theta', status: 'done', steps: ['1 | only | -'] }),
    },
    { path: `${EPICS}/nofm.md`, text: epicText({ slug: 'nofm', noFrontmatter: true }) },
    { path: `${EPICS}/missingkey.md`, text: epicText({ slug: 'missingkey', drop: ['summary'] }) },
    {
      path: `${EPICS}/extrakey.md`,
      text: epicText({ slug: 'extrakey', extraKey: 'owner: someone' }),
    },
    { path: `${EPICS}/badstatus.md`, text: epicText({ slug: 'badstatus', status: 'finished' }) },
    { path: `${EPICS}/mismatch.md`, text: epicText({ slug: 'mismatch', fmEpic: 'other-slug' }) },
    { path: `${EPICS}/nosteps.md`, text: epicText({ slug: 'nosteps', steps: null }) },
    { path: `${EPICS}/unclosed.md`, text: epicText({ slug: 'unclosed', unclosed: true }) },
    {
      path: `${EPICS}/badline.md`,
      text: epicText({ slug: 'badline', steps: ['1 | fine | -', 'two broken'] }),
    },
    {
      path: `${EPICS}/dupstep.md`,
      text: epicText({ slug: 'dupstep', steps: ['1 | a | -', '1 | b | -'] }),
    },
    {
      path: `${EPICS}/notinc.md`,
      text: epicText({ slug: 'notinc', steps: ['2 | a | -', '1 | b | -'] }),
    },
    {
      path: `${EPICS}/badneed.md`,
      text: epicText({ slug: 'badneed', steps: ['1 | a | -', '2 | b | 5'] }),
    },
    { path: `${EPICS}/nodone.md`, text: epicText({ slug: 'nodone', omitDoneWhen: true }) },
    { path: `${EPICS}/Bad_Name.md`, text: 'not an epic file\n' },
    { path: `${EPICS}/notes.txt`, text: 'not an epic file\n' },
    plan('ready', 7001, { epic: 'gamma' }),
    plan('ready', 7002, { epic: 'gamma', epicStep: 9 }),
    plan('archive', 7101, { epic: 'delta', epicStep: 1, status: SHIPPED }),
    plan('archive', 7201, { epic: 'epsilon', epicStep: 1, status: SHIPPED }),
    plan('ready', 7301, { epic: 'theta', epicStep: 1 }),
    plan('ready', 7401, { epic: 'ghost-epic', epicStep: 1 }),
    plan('ready', 7402, { epic: 'ghost-epic', epicStep: 2 }),
    plan('ready', 7501, { epic: 'Bad_Value' }),
    plan('ready', 7502, { epic: 'gamma', epicStep: 0 }),
    plan('ready', 7503, { epic: 'none', epicStep: 3 }),
  ];
  return makeRepo({ config: {}, files });
}

test('every warning, parser problem kind and record problem kind is printed and the view exits 0', () => {
  const repo = fixtureWarnings();
  const text = run(repo, []);
  assert.equal(text.code, 0, text.err);
  const json = runJson(repo);
  const kinds = new Set(json.warnings.map((w) => w.kind));
  for (const kind of [
    'epic-no-file',
    'epic-not-open',
    'task-no-step',
    'task-step-missing',
    'proof-step-left',
    'proof-landed-epic-open',
    'open-epic-idle',
    'epic-file-problem',
    'plan-key-problem',
  ])
    assert.ok(kinds.has(kind), `no ${kind} warning`);
  // Each warning is on the printed page too.
  for (const w of json.warnings) assert.ok(text.out.includes(`[${w.kind}] ${w.text}`), w.text);

  const byKind = (kind) => json.warnings.filter((w) => w.kind === kind);
  assert.equal(byKind('epic-no-file').length, 1, 'one line per slug, not per plan');
  assert.match(byKind('epic-no-file')[0].text, /"ghost-epic".*named by 2 plan\(s\): 7401, 7402/);
  assert.match(byKind('task-no-step')[0].text, /plan 7001 names epic "gamma" but has no epicStep/);
  assert.match(byKind('task-step-missing')[0].text, /plan 7002 names step 9 of epic "gamma"/);
  assert.match(byKind('proof-step-left')[0].text, /epic "delta": every step but the proof step/);
  assert.match(byKind('proof-landed-epic-open')[0].text, /epic "epsilon".*still open/);
  assert.ok(byKind('open-epic-idle').some((w) => w.epic === 'zeta'));
  assert.match(byKind('epic-not-open')[0].text, /epic "theta" is done, and 1 of its tasks/);

  const parserKinds = new Set(byKind('epic-file-problem').map((w) => w.problemKind));
  for (const kind of [
    'no-frontmatter',
    'missing-key',
    'extra-key',
    'bad-status',
    'epic-slug-mismatch',
    'missing-section',
    'no-steps-block',
    'unclosed-steps-block',
    'bad-step-line',
    'duplicate-step-number',
    'step-not-increasing',
    'bad-step-need',
    'unexpected-file',
  ])
    assert.ok(parserKinds.has(kind), `no parser problem of kind ${kind}`);

  const keyProblems = byKind('plan-key-problem').map((w) => w.text);
  assert.ok(
    keyProblems.some((t) => /^plan 7501: epic: /.test(t)),
    'a malformed epic value',
  );
  assert.ok(
    keyProblems.some((t) => /^plan 7502: epicStep: /.test(t)),
    'a malformed epicStep value',
  );
  assert.ok(
    keyProblems.some((t) => /^plan 7503: epicStep: .*needs an `epic:`/.test(t)),
    'epicStep beside none',
  );

  for (const argv of [['gamma'], ['ghost-epic'], ['nofm'], ['--files']])
    assert.equal(run(repo, argv).code, 0, `${argv.join(' ')} exits 0 too`);
});

// --- no epics, no file ------------------------------------------------------------------------

test('with no epic files the view says so, counts the plain plans and exits 0; a slug with no file lists its plans', () => {
  const files = [
    plan('ready', 6401, { epic: 'none' }),
    plan('ready', 6402, { epic: 'none' }),
    plan('ready', 6403, {}),
    plan('parked', 6404, {}),
    plan('pending-approval', 6405, {}),
    plan('ready', 6406, { epic: 'ghost', epicStep: 1 }),
    plan('waiting-date', 6407, { epic: 'ghost', epicStep: 2 }),
  ];
  const repo = makeRepo({ config: {}, files });
  const r = run(repo, []);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /there are no epic files on this master/);
  assert.match(r.out, /^Stand-alone plans \(epic: none\): 2$/m);
  assert.match(r.out, /^Plans with no usable epic: key: 3$/m);
  assert.match(r.out, /\[epic-no-file\] epic "ghost" has no file on master/);

  const slug = run(repo, ['ghost']);
  assert.equal(slug.code, 0, slug.err);
  assert.match(
    slug.out,
    new RegExp(`epic ghost: no file ${EPICS.replaceAll('.', '\\.')}/ghost\\.md on this master`),
  );
  assert.match(slug.out, /2 plan\(s\) name it:\n\s+6406 .*\n\s+6407 /);
  const none = run(repo, ['unknown-slug']);
  assert.equal(none.code, 0);
  assert.match(none.out, /no file .*\n\s+no plan names this epic either/);
  const json = runJson(repo, ['ghost']);
  assert.equal(json.file, false);
  assert.deepEqual(
    json.plans.map((p) => p.id),
    ['6406', '6407'],
  );
});

// --- the holder column ------------------------------------------------------------------------

test('the holder column reads the epic claim: held, released, and unknown when it cannot be read', () => {
  const repo = fixtureTwoEpics();
  const env = { COORD_SESSION_ID: 'session-one' };
  assert.equal(
    claimMain(['take', 'alpha'], { mainDir: repo.dir, env, out: () => {}, err: () => {} }),
    0,
  );
  const held = runJson(repo).epics[0].holder;
  assert.equal(held.state, 'held');
  assert.equal(held.session, 'session-one');
  assert.match(run(repo, []).out, /holder: held by session-one on /);
  assert.equal(
    claimMain(['release', 'alpha'], { mainDir: repo.dir, env, out: () => {}, err: () => {} }),
    0,
  );
  assert.equal(runJson(repo).epics[0].holder.state, 'not-held');
  const unknown = run(repo, [], { readHolders: () => null });
  assert.match(unknown.out, /holder: unknown/);
});

test('a holder equal to the current session prints as "this session"; another session prints by id', () => {
  const repo = fixtureTwoEpics();
  const env = { COORD_SESSION_ID: 'session-one' };
  assert.equal(
    claimMain(['take', 'alpha'], { mainDir: repo.dir, env, out: () => {}, err: () => {} }),
    0,
  );
  const mine = run(repo, [], { sessionId: 'session-one' });
  assert.match(mine.out, /holder: held by this session on /);
  assert.doesNotMatch(mine.out, /held by session-one/);
  assert.match(run(repo, [], { sessionId: 'session-two' }).out, /holder: held by session-one on /);
  assert.equal(runJson(repo, [], { sessionId: 'session-one' }).epics[0].holder.mine, true);
});

test('a parked epic whose tasks are all parked is healthy; a task in an open lane still warns', () => {
  const repo = makeRepo({
    config: CONFIG,
    files: [
      {
        path: `${EPICS}/mu.md`,
        text: epicText({ slug: 'mu', status: 'parked', steps: ['1 | only | -'] }),
      },
      plan('parked', 6601, { epic: 'mu' }),
      plan('parked', 6602, { epic: 'mu' }),
    ],
  });
  assert.deepEqual(
    runJson(repo).warnings.filter((x) => x.kind === 'epic-not-open'),
    [],
  );
  const repo2 = makeRepo({
    config: CONFIG,
    files: [
      {
        path: `${EPICS}/mu.md`,
        text: epicText({ slug: 'mu', status: 'parked', steps: ['1 | only | -'] }),
      },
      plan('parked', 6601, { epic: 'mu' }),
      plan('ready', 6603, { epic: 'mu' }),
    ],
  });
  const w = runJson(repo2).warnings.filter((x) => x.kind === 'epic-not-open');
  assert.equal(w.length, 1);
  assert.match(w[0].text, /1 of its tasks are not archived: 6603/);
});

// --- usage and faults -------------------------------------------------------------------------

test('a usage error exits 2 and prints the usage; a store that cannot be read exits 1', () => {
  const repo = fixtureTwoEpics();
  for (const argv of [['--bogus'], ['Bad_Slug'], ['--files', 'alpha'], ['alpha', 'beta']]) {
    const r = run(repo, argv);
    assert.equal(r.code, 2, argv.join(' '));
    assert.match(r.err, /usage: epics-view\.mjs/);
    assert.equal(r.out, '', 'nothing is printed to the output on a usage error');
  }
  const bare = makeNoRepoRoot('epicsview-norepo-');
  const errs = [];
  const code = main([], { repoDir: bare, out: () => {}, err: (s) => errs.push(s) });
  assert.equal(code, 1);
  assert.match(errs.join(' '), /the plan store could not be read/);
});

// --- a real plans ref -------------------------------------------------------------------------

test('on a fixture with a real plans ref the view reads the plans ref and the epic file from master', () => {
  const repo = makeIsolatedRepo({
    prefix: 'epicsview',
    startFolder: 'ready',
    basename: '6501-Fixture-seed.md',
    body: planBody({ title: 'seed', epic: 'omega', epicStep: 1 }),
  });
  try {
    const add = (p) => {
      mkdirSync(dirname(join(repo.dir, p.path)), { recursive: true });
      writeFileSync(join(repo.dir, p.path), p.text);
    };
    add({
      path: `${EPICS}/omega.md`,
      text: epicText({ slug: 'omega', steps: ['1 | one | -', '2 | two | 1'] }),
    });
    add(plan('in-progress', 6502, { epic: 'omega', epicStep: 2 }));
    repo.g('add', '-A');
    repo.g('commit', '-qm', 'fixture plans and epic');
    repo.g('push', '-q', 'origin', 'master');
    seedPlanStore(repo.dir);
    const json = JSON.parse(
      (() => {
        const out = [];
        const errors = [];
        const code = main(['--json'], {
          repoDir: repo.dir,
          readHolders: () => ({}),
          sessionId: null,
          out: (s) => out.push(s),
          err: (s) => errors.push(s),
        });
        assert.equal(code, 0, errors.join('\n'));
        return out.join('\n');
      })(),
    );
    assert.notEqual(json.plansSha, json.masterSha, 'the plans come from their own ref');
    assert.equal(json.epics.length, 1);
    assert.equal(json.epics[0].slug, 'omega');
    assert.equal(json.epics[0].counts.ready, 1);
    assert.equal(json.epics[0].counts.building, 1);
  } finally {
    repo.cleanup();
  }
});

// --- one plan against the others (--files --plan, plan 8466) ------------------------------------

const PLAN_CONFIG = {
  seedShardDir: 'data/records',
  shardIdPattern: 'r/(r-\\d+)\\.json',
  land: { overlapIgnorePaths: ['ignored/', 'docs/'], overlapDataRoots: ['data/'] },
};

function fixtureOnePlan() {
  const files = [
    plan('ready', 7001, {
      files: [
        'lib/a.mjs',
        'lib/deep/er/',
        'docs/x.md',
        'ignored/y.txt',
        'data/records/r/r-1.json',
        'data/records/r/r-1.sidecar',
        'data/other/z.json',
        'data/sets/uk/',
      ],
      mayChange: ['lib/maybe.mjs'],
    }),
    plan('in-progress', 7002, { files: ['lib/a.mjs'] }),
    plan('ready', 7003, { files: ['lib/unrelated.mjs'], note: 'Reads `lib/a.mjs` first.' }),
    plan('ready', 7004, { files: ['docs/x.md', 'ignored/y.txt'] }),
    plan('waiting-blocked', 7005, {
      files: [
        'data/records/r/r-1.json',
        'data/records/r/r-1.sidecar',
        'data/other/z.json',
        'data/sets/uk/',
      ],
    }),
    plan('ready', 7006, {}),
    plan('parked', 7007, { files: ['lib/deep/er/inside.mjs'] }),
    plan('ready', 7008, { files: ['lib/own.mjs'], mayChange: ['lib/a.mjs'] }),
    plan('ready', 7009, { files: ['lib/maybe.mjs'] }),
    plan('archive', 7010, { files: ['lib/a.mjs'], status: SHIPPED }),
  ];
  return makeRepo({ config: PLAN_CONFIG, files });
}

// The lines from one heading to the next blank line.
function sectionOf(out, heading) {
  const lines = out.split('\n');
  const at = lines.findIndex((l) => l.startsWith(heading));
  assert.ok(at >= 0, `no "${heading}" in:\n${out}`);
  const end = lines.indexOf('', at);
  return lines.slice(at, end < 0 ? lines.length : end).join('\n');
}

test('--files --plan: lists the plans sharing a code file, not a mention, docs or an ignored path', () => {
  const repo = fixtureOnePlan();
  const r = run(repo, ['--files', '--plan', '7001']);
  assert.equal(r.code, 0, r.err);
  const code = sectionOf(r.out, 'SAME CODE FILES');
  assert.match(code, /^SAME CODE FILES \(2\)/);
  assert.match(code, /^ {2}7002 Fixture-task-7002 \| building\n {4}lib\/a\.mjs$/m);
  assert.match(code, /^ {2}7007 Fixture-task-7007 \| parked\n {4}lib\/deep\/er\/inside\.mjs$/m);
  assert.doesNotMatch(r.out, /7003|7004|7010|docs\/|ignored\//);
  const maybe = sectionOf(r.out, 'ONLY THROUGH A "MAY CHANGE" LIST');
  assert.match(maybe, /7008 Fixture-task-7008 \| ready\n {4}lib\/a\.mjs \(may change\)/);
  assert.match(maybe, /7009 Fixture-task-7009 \| ready\n {4}lib\/maybe\.mjs \(may change\)/);
});

test('--files --plan: shared data prints as folder counts, never single files', () => {
  const repo = fixtureOnePlan();
  const r = run(repo, ['--files', '--plan', '7001']);
  const data = sectionOf(r.out, 'SHARED DATA');
  assert.match(data, /7005 Fixture-task-7005 \| waiting in waiting-blocked/);
  assert.match(data, /^ {4}data\/records\/r\/: 2 files$/m);
  assert.match(data, /^ {4}data\/other\/: 1 file$/m);
  assert.match(data, /^ {4}data\/sets\/uk\/: the folder itself is listed by both$/m);
  assert.doesNotMatch(r.out, /r-1|z\.json/);
});

test('--files --plan: says how many plans have no file list, and when there is nothing', () => {
  const repo = fixtureOnePlan();
  const r = run(repo, ['--files', '--plan', '7001']);
  assert.match(r.out, /^Open plans with no file list or no readable entry: 1 of 9 \(7006\)$/m);
  const none = run(repo, ['--files', '--plan', '7003']);
  assert.match(none.out, /No other open plan shares a code file with it\./);
  assert.match(none.out, /No shared data\./);
  const bare = run(repo, ['--files', '--plan', '7006']);
  assert.equal(bare.code, 0, bare.err);
  assert.match(bare.out, /7006 has no file list or no readable entry/);
  assert.doesNotMatch(bare.out, /No other open plan shares/);
});

test('--files --plan: a comma list and a basename; --json carries the same data', () => {
  const repo = fixtureOnePlan();
  const many = run(repo, ['--files', '--plan', '7001,7003']);
  assert.equal(many.code, 0, many.err);
  assert.match(many.out, /^PLAN 7001 /m);
  assert.match(many.out, /^PLAN 7003 /m);
  assert.equal(many.out.match(/Open plans with no file list/g).length, 1);
  const one = runJson(repo, ['--files', '--plan', '7001-Fixture-task-7001.md']);
  assert.equal(one.plan.id, '7001');
  assert.ok(one.masterSha && one.plansSha);
  assert.deepEqual(
    one.sharedCode.map((p) => [p.id, p.possibleOnly]),
    [
      ['7002', false],
      ['7007', false],
      ['7008', true],
      ['7009', true],
    ],
  );
  assert.deepEqual(one.sharedData[0].folders[0], {
    folder: 'data/other/',
    class: 'data',
    files: 1,
    possibleFiles: 0,
    folderEntry: false,
  });
  assert.deepEqual(one.noList, { count: 1, planIds: ['7006'] });
  const two = runJson(repo, ['--files', '--plan', '7001,7003']);
  assert.deepEqual(
    two.plans.map((p) => p.plan.id),
    ['7001', '7003'],
  );
});

test('--files --plan: usage errors and an id that is not an open plan exit 2', () => {
  const repo = fixtureOnePlan();
  for (const argv of [
    ['--plan', '7001'],
    ['--files', '--plan'],
    ['--files', '--plan', '--json'],
    ['--files', '--plan', 'abc'],
    ['--files', '--plan', '7001,'],
    ['--files', '--plan', '7001', '--plan', '7002'],
  ]) {
    const r = run(repo, argv);
    assert.equal(r.code, 2, argv.join(' '));
    assert.match(r.err, /usage: epics-view/);
  }
  for (const argv of ['7010', '9999', '7001,9999', '7001-Other.md']) {
    const r = run(repo, ['--files', '--plan', argv]);
    assert.equal(r.code, 2, argv);
    assert.match(r.err, /not an open plan/);
    assert.equal(r.out, '');
  }
});

test('a draft keeps an epic step open even after another task lands', () => {
  const repo = makeRepo({
    config: CONFIG,
    files: [
      { path: EPICS + '/mu.md', text: epicText({ slug: 'mu', steps: ['1 | only | -'] }) },
      plan('archive', 6601, { epic: 'mu', epicStep: 1 }),
      plan('drafts', 6602, { epic: 'mu', epicStep: 1 }),
    ],
  });
  const epic = runJson(repo).epics[0];
  assert.equal(epic.counts.drafting, 1);
  assert.equal(epic.steps[0].landed, false);
  assert.match(run(repo, ['mu']).out, /6602 .*\[still being discussed\]/);
});
