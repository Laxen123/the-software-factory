// Name-paired test of scripts/coord/measure-hook-cutoffs.mjs (plan 6581; a new module, so a new
// test file). The tool is exercised through its CLI on small transcript fixtures in a temp folder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();
const TOOL = join(dirname(fileURLToPath(import.meta.url)), 'measure-hook-cutoffs.mjs');
const GUARD = 'bash scripts/hooks/worktree-guard.sh';

function runTool(args) {
  const res = spawnSync(process.execPath, [TOOL, ...args], { encoding: 'utf8' });
  return { code: res.status, out: res.stdout, err: res.stderr };
}

const jsonl = (records) => `${records.map((r) => JSON.stringify(r)).join('\n')}\n`;
const call = (id, uuid, timestamp, name = 'Bash') => ({
  uuid,
  timestamp,
  message: { content: [{ type: 'tool_use', id, name, input: {} }] },
});
const result = (id, uuid, timestamp, isError = false) => ({
  uuid,
  timestamp,
  message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: isError }] },
});
const cutoff = (toolUseID, uuid, timestamp, durationMs, extra = {}) => ({
  uuid,
  timestamp,
  attachment: {
    type: 'hook_cancelled',
    hookEvent: 'PreToolUse',
    hookName: 'PreToolUse:Bash',
    command: GUARD,
    toolUseID,
    timedOut: true,
    timeoutMs: 10000,
    durationMs,
    ...extra,
  },
});

function fixtureFolder() {
  const root = mkdtempSync(join(tmpdir(), 'mhc-'));
  mkdirSync(join(root, 'sess', 'subagents'), { recursive: true });
  writeFileSync(
    join(root, 'sess.jsonl'),
    jsonl([
      // before --since: never counted
      call('old', 'u0', '2026-11-20T09:00:00Z'),
      cutoff('old', 'u0c', '2026-11-20T09:00:01Z', 11000),
      // three cut-off Bash calls: one ordinary result, one error result, one with no result
      call('t1', 'u1', '2026-11-22T12:00:00Z'),
      cutoff('t1', 'u1c', '2026-11-22T12:00:11Z', 11000),
      result('t1', 'u1r', '2026-11-22T12:00:12Z'),
      call('t2', 'u2', '2026-11-22T12:10:00Z'),
      cutoff('t2', 'u2c', '2026-11-22T12:10:21Z', 21000),
      result('t2', 'u2r', '2026-11-22T12:10:22Z', true),
      call('t3', 'u3', '2026-11-22T13:00:00Z'),
      cutoff('t3', 'u3c', '2026-11-22T13:00:31Z', 31000),
      // a Bash call whose hook was not cut off
      call('t4', 'u4', '2026-11-22T13:05:00Z'),
      result('t4', 'u4r', '2026-11-22T13:05:01Z'),
      // a hook that finished late is not a cut-off
      cutoff('t4', 'u4c', '2026-11-22T13:05:02Z', 9000, { timedOut: false }),
      // a Stop hook cut off, named by hookName because it has no command text
      {
        uuid: 'us',
        timestamp: '2026-11-22T14:00:00Z',
        attachment: {
          type: 'hook_cancelled',
          hookEvent: 'Stop',
          hookName: 'Stop',
          timedOut: true,
          durationMs: 15400,
        },
      },
      // an unrelated record and a broken line must not stop the read
      { uuid: 'ux', timestamp: '2026-11-22T14:00:01Z', message: { content: 'plain text' } },
    ]) + 'not json\n',
  );
  // the same cut-off repeated by a resumed session in a sub-folder transcript: counted once
  writeFileSync(
    join(root, 'sess', 'subagents', 'agent-1.jsonl'),
    jsonl([
      cutoff('t1', 'u1c', '2026-11-22T12:00:11Z', 11000),
      call('s1', 'us1', '2026-11-22T12:30:00Z', 'Read'),
    ]),
  );
  return root;
}

test('counts cut-offs per hook with durations, hours and tool results', () => {
  const root = fixtureFolder();
  const { code, out } = runTool(['--dir', root, '--since', '2026-11-22T00:00:00Z', '--json']);
  assert.equal(code, 0);
  const report = JSON.parse(out);
  assert.equal(report.files, 2);
  const guard = report.hooks.find((h) => h.hook === GUARD);
  assert.ok(guard, 'the worktree guard row exists (non-vacuity)');
  assert.equal(guard.event, 'PreToolUse');
  assert.equal(
    guard.cutOffs,
    3,
    'the pre-since record, the timedOut:false record and the repeat do not count',
  );
  assert.deepEqual(guard.durationMs, { min: 11000, median: 21000, max: 31000 });
  assert.deepEqual(guard.perHour, { '2026-11-22T12': 2, '2026-11-22T13': 1 });
  assert.equal(guard.tool, 'Bash');
  assert.equal(guard.toolCalls, 3 + 1, 'Bash calls since the date: t1, t2, t3, t4');
  assert.deepEqual(guard.cutOffCallResults, { ordinary: 1, error: 1, none: 1 });
  const stop = report.hooks.find((h) => h.hook === 'Stop');
  assert.equal(stop.cutOffs, 1);
  assert.equal(stop.toolCalls, undefined, 'only a PreToolUse hook reports tool calls');
});

test('--since is optional and an earlier cut-off then counts', () => {
  const root = fixtureFolder();
  const report = JSON.parse(runTool(['--dir', root, '--json']).out);
  assert.equal(report.hooks.find((h) => h.hook === GUARD).cutOffs, 4);
});

test('several --dir folders are read together', () => {
  const a = fixtureFolder();
  const b = mkdtempSync(join(tmpdir(), 'mhc-b-'));
  writeFileSync(
    join(b, 'other.jsonl'),
    jsonl([cutoff('z1', 'z1c', '2026-11-23T10:00:00Z', 12000)]),
  );
  const report = JSON.parse(
    runTool(['--dir', a, '--dir', b, '--since', '2026-11-22', '--json']).out,
  );
  assert.equal(report.hooks.find((h) => h.hook === GUARD).cutOffs, 4);
  assert.equal(report.files, 3);
});

test('the text report names the hook, the count and the result split', () => {
  const root = fixtureFolder();
  const { out } = runTool(['--dir', root, '--since', '2026-11-22T00:00:00Z']);
  assert.match(out, /PreToolUse {2}bash scripts\/hooks\/worktree-guard\.sh/);
  assert.match(out, /cut-offs: 3/);
  assert.match(out, /ordinary 1, error 1, none 1/);
  assert.match(out, /2026-11-22T12h 2, 2026-11-22T13h 1/);
});

test('an empty folder prints a no-records line and exits 0', () => {
  const empty = mkdtempSync(join(tmpdir(), 'mhc-empty-'));
  const { code, out } = runTool(['--dir', empty]);
  assert.equal(code, 0);
  assert.match(out, /no cut-off/);
});

test('missing or bad arguments exit 2 with a message and no report', () => {
  for (const args of [[], ['--dir'], ['--dir', '/tmp', '--since', 'not-a-date'], ['--bogus']]) {
    const { code, err, out } = runTool(args);
    assert.equal(code, 2, `args ${JSON.stringify(args)}`);
    assert.match(err, /measure-hook-cutoffs:/);
    assert.equal(out, '');
  }
});

// ── plan 6925: the refusal half, --until and the folder and file-age filters ────────────────────
const CD_REASON =
  'bash-shape-guard: this command opens with `cd` (or chains one after a separator).';
const TAIL_REASON = 'gate-output-truncation-guard: git push is piped into tail without saving.';
const bashCall = (id, uuid, timestamp, command) => ({
  uuid,
  timestamp,
  type: 'assistant',
  message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] },
});
const refusal = (id, uuid, timestamp, reason, shape = 'string') => ({
  uuid,
  timestamp,
  type: 'user',
  message: {
    content: [
      {
        type: 'tool_result',
        tool_use_id: id,
        is_error: true,
        content:
          shape === 'string'
            ? `PreToolUse:Bash hook error: ${reason}\nsecond line`
            : [{ type: 'text', text: `PreToolUse:Bash hook error: ${reason}` }],
      },
    ],
  },
});

function refusalFixture() {
  const root = mkdtempSync(join(tmpdir(), 'mhc-ref-'));
  const proj = join(root, '-home-x-vetapp');
  const other = join(root, '-home-x-other');
  mkdirSync(join(proj, 'sess', 'subagents'), { recursive: true });
  mkdirSync(other, { recursive: true });
  writeFileSync(
    join(proj, 'top.jsonl'),
    jsonl([
      bashCall('a1', 'r1', '2026-11-22T10:00:00Z', 'cd /abs/repo && git status'),
      refusal('a1', 'r1r', '2026-11-22T10:00:01Z', CD_REASON),
      bashCall('a2', 'r2', '2026-11-22T10:05:00Z', 'cd /abs/other'),
      refusal('a2', 'r2r', '2026-11-22T10:05:01Z', CD_REASON, 'array'),
      bashCall('a3', 'r3', '2026-11-23T10:00:00Z', 'git push 2>&1 | tail -5'),
      refusal('a3', 'r3r', '2026-11-23T10:00:01Z', TAIL_REASON),
      // an ordinary error result and a non-error mention are not refusals
      bashCall('a4', 'r4', '2026-11-22T11:00:00Z', 'false'),
      result('a4', 'r4r', '2026-11-22T11:00:01Z', true),
    ]),
  );
  writeFileSync(
    join(proj, 'sess', 'subagents', 'agent-g.jsonl'),
    jsonl([
      bashCall('h1', 'h1u', '2026-11-22T12:00:00Z', 'cd /abs/repo'),
      refusal('h1', 'h1r', '2026-11-22T12:00:01Z', CD_REASON),
    ]),
  );
  writeFileSync(
    join(proj, 'sess', 'subagents', 'agent-g.meta.json'),
    '{"agentType":"general-purpose"}',
  );
  writeFileSync(
    join(proj, 'sess', 'subagents', 'agent-n.jsonl'),
    jsonl([
      bashCall('n1', 'n1u', '2026-11-22T12:10:00Z', 'cd /abs/repo'),
      refusal('n1', 'n1r', '2026-11-22T12:10:01Z', CD_REASON),
      bashCall('n2', 'n2u', '2026-11-22T12:11:00Z', 'cd /abs/repo'),
      refusal('n2', 'n2r', '2026-11-22T12:11:01Z', CD_REASON),
    ]),
  );
  // no meta file: the type is unknown
  writeFileSync(
    join(other, 'o.jsonl'),
    jsonl([
      bashCall('o1', 'o1u', '2026-11-22T09:00:00Z', 'cd /abs/other'),
      refusal('o1', 'o1r', '2026-11-22T09:00:01Z', CD_REASON),
    ]),
  );
  return root;
}

test('refusals: grouped by reason with top-level and helper counts, types, logs hit and openings', () => {
  const root = refusalFixture();
  const { code, out } = runTool(['--dir', root, '--json']);
  assert.equal(code, 0);
  const { refusals } = JSON.parse(out);
  assert.equal(refusals.total, 7);
  const cd = refusals.groups.find((g) => g.reason.startsWith('bash-shape-guard: this command'));
  assert.ok(cd, 'the cd group exists (non-vacuity)');
  assert.equal(cd.reason.length <= 60, true);
  assert.equal(cd.refusals, 6);
  assert.equal(cd.topLevel, 3, 'two in top.jsonl and one in the other project');
  assert.equal(cd.helper, 3);
  assert.deepEqual(cd.helperByType, { unknown: 2, 'general-purpose': 1 });
  assert.equal(cd.logsHit, 4);
  assert.equal(cd.logsHitMoreThanOnce, 2, 'top.jsonl and agent-n.jsonl were refused twice');
  assert.deepEqual(cd.openings[0], { opening: 'cd <path>', count: 6 });
  const tail = refusals.groups.find((g) => g.reason.startsWith('gate-output-truncation-guard'));
  assert.deepEqual(
    [tail.refusals, tail.topLevel, tail.helper, tail.logsHit, tail.logsHitMoreThanOnce],
    [1, 1, 0, 1, 0],
  );
  assert.deepEqual(tail.openings, [{ opening: 'git push', count: 1 }]);
  assert.equal(refusals.groups[0].reason, cd.reason, 'largest group first');
});

test('refusals: digits in a reason show as N, so two ids are one group', () => {
  const root = mkdtempSync(join(tmpdir(), 'mhc-digits-'));
  writeFileSync(
    join(root, 'd.jsonl'),
    jsonl([
      refusal('x1', 'x1r', '2026-11-22T10:00:00Z', 'guard: command is 10001 characters'),
      refusal('x2', 'x2r', '2026-11-22T10:01:00Z', 'guard: command is 12345 characters'),
    ]),
  );
  const { refusals } = JSON.parse(runTool(['--dir', root, '--json']).out);
  assert.equal(refusals.groups.length, 1);
  assert.equal(refusals.groups[0].reason, 'guard: command is NNNNN characters');
  assert.equal(refusals.groups[0].openings[0].opening, '(unknown)', 'no tool_use: opening unknown');
});

test('refusals: the text report prints the refusal section after the cut-off sections', () => {
  const root = refusalFixture();
  const { out } = runTool(['--dir', root]);
  assert.match(out, /refusals \(tool results holding "hook error:"\)/);
  assert.match(out, /refusals: 6 \(top-level 3, helpers 3\)/);
  assert.match(out, /helpers by type: unknown 2, general-purpose 1/);
  assert.match(out, /logs hit: 4; logs hit more than once: 2/);
  assert.match(out, /commonest openings: cd <path> 6/);
  const empty = mkdtempSync(join(tmpdir(), 'mhc-empty2-'));
  assert.match(runTool(['--dir', empty]).out, /no refusal \(hook error\) records found/);
});

test('refusals: the substring line filter changes no count', () => {
  const root = refusalFixture();
  // padding lines that hold neither "hook error", "hook_cancelled" nor a tool block
  writeFileSync(
    join(root, '-home-x-vetapp', 'pad.jsonl'),
    jsonl(Array.from({ length: 50 }, (_, i) => ({ uuid: `p${i}`, message: { content: 'hello' } }))),
  );
  const { refusals } = JSON.parse(runTool(['--dir', root, '--json']).out);
  assert.equal(refusals.total, 7);
});

test('the fixture cut-off report keeps its keys and gains refusals', () => {
  const report = JSON.parse(runTool(['--dir', fixtureFolder(), '--json']).out);
  assert.deepEqual(Object.keys(report).sort(), [
    'dirMatch',
    'durations',
    'files',
    'filesFound',
    'filesRead',
    'folderContains',
    'hooks',
    'refusals',
    'since',
    'until',
  ]);
  assert.equal(report.refusals.total, 0);
});

test('--until is an exclusive end for cut-offs and refusals', () => {
  const root = refusalFixture();
  const { refusals } = JSON.parse(
    runTool(['--dir', root, '--since', '2026-11-22', '--until', '2026-11-23', '--json']).out,
  );
  assert.equal(refusals.total, 6, 'the 2026-11-23 push refusal is outside');
  const exact = JSON.parse(
    runTool(['--dir', root, '--until', '2026-11-23T10:00:01Z', '--json']).out,
  );
  assert.equal(exact.refusals.total, 6, 'a record exactly at --until is outside');
  const cut = JSON.parse(
    runTool([
      '--dir',
      fixtureFolder(),
      '--since',
      '2026-11-22',
      '--until',
      '2026-11-22T13:00:00Z',
      '--json',
    ]).out,
  );
  assert.equal(cut.hooks.find((h) => h.hook === GUARD).cutOffs, 2);
  assert.match(runTool(['--dir', root, '--until', '2026-11-23']).out, /until 2026-11-23/);
  assert.equal(runTool(['--dir', root, '--until', 'nope']).code, 2);
});

test('--folder-contains walks only matching project folders, files in the root are left out', () => {
  const root = refusalFixture();
  writeFileSync(
    join(root, 'loose.jsonl'),
    jsonl([refusal('l1', 'l1r', '2026-11-22T10:00:00Z', CD_REASON)]),
  );
  const all = JSON.parse(runTool(['--dir', root, '--json']).out);
  assert.equal(all.files, 5);
  const only = JSON.parse(runTool(['--dir', root, '--folder-contains', 'vetapp', '--json']).out);
  assert.equal(only.files, 3, 'top.jsonl and the two helper logs');
  assert.equal(only.refusals.total, 6);
  assert.equal(only.folderContains, 'vetapp');
  assert.equal(runTool(['--dir', root, '--folder-contains', '']).code, 2);
});

test('the file-age filter skips a file not changed since --since, before opening it', () => {
  const root = refusalFixture();
  const old = new Date('2026-11-01T00:00:00Z');
  utimesSync(join(root, '-home-x-other', 'o.jsonl'), old, old);
  const filtered = JSON.parse(runTool(['--dir', root, '--since', '2026-11-20', '--json']).out);
  assert.equal(filtered.files, 3, 'the old file is not counted as read');
  assert.equal(filtered.refusals.total, 6, 'the old file held one of the 7');
  const unfiltered = JSON.parse(runTool(['--dir', root, '--json']).out);
  assert.equal(unfiltered.files, 4);
});

test('review f82783: a refusal in the window keeps the command of a call made before --since', () => {
  const root = mkdtempSync(join(tmpdir(), 'mhc-edge-'));
  writeFileSync(
    join(root, 'e.jsonl'),
    jsonl([
      bashCall('e1', 'e1c', '2026-11-21T23:59:59Z', 'cd /x/y && git status'),
      refusal('e1', 'e1r', '2026-11-22T00:00:01Z', CD_REASON),
    ]),
  );
  const { refusals } = JSON.parse(runTool(['--dir', root, '--since', '2026-11-22', '--json']).out);
  assert.equal(refusals.total, 1);
  assert.deepEqual(refusals.groups[0].openings, [{ opening: 'cd <path>', count: 1 }]);
});

// ── plan 6928 task 1: --dir-match, per-day table, timeoutMs, durations, command and path split ──
const OWNER = 'bash scripts/hooks/worktree-owner-guard.sh';
const toolCall = (id, uuid, timestamp, name, input, cwd) => ({
  uuid,
  timestamp,
  cwd,
  type: 'assistant',
  message: { content: [{ type: 'tool_use', id, name, input }] },
});
const hookCut = (id, uuid, timestamp, hookName, command, extra = {}) => ({
  uuid,
  timestamp,
  attachment: {
    type: 'hook_cancelled',
    hookEvent: hookName.split(':')[0],
    hookName,
    command,
    toolUseID: id,
    timedOut: true,
    timeoutMs: 10000,
    durationMs: 10500,
    ...extra,
  },
});
const success = (uuid, timestamp, hookName, command, durationMs, extra = {}) => ({
  uuid,
  timestamp,
  attachment: {
    type: 'hook_success',
    hookEvent: hookName.split(':')[0],
    hookName,
    command,
    toolUseID: `s-${uuid}`,
    stdout: '',
    stderr: '',
    exitCode: 0,
    durationMs,
    ...extra,
  },
});

function splitFixture() {
  const root = mkdtempSync(join(tmpdir(), 'mhc-split-'));
  const proj = join(root, '-Users-user-Hobby-VetApp');
  mkdirSync(proj, { recursive: true });
  mkdirSync(join(root, '-Users-user-elsewhere'), { recursive: true });
  const main = 'C:\\Users\\user\\Desktop\\Claude\\Hobby\\vetapp';
  const wt = `${main}\\.claude\\worktrees\\6928-fix-push-guard`;
  writeFileSync(
    join(proj, 'a.jsonl'),
    jsonl([
      // word in the command
      toolCall('c1', 'k1', '2026-11-24T10:00:00Z', 'Bash', { command: 'git push origin x' }, main),
      hookCut('c1', 'k1c', '2026-11-24T10:00:11Z', 'PreToolUse:Bash', GUARD),
      // word only in the description
      toolCall(
        'c2',
        'k2',
        '2026-11-24T11:00:00Z',
        'Bash',
        { command: 'ls', description: 'Check lock state' },
        main,
      ),
      hookCut('c2', 'k2c', '2026-11-24T11:00:11Z', 'PreToolUse:Bash', GUARD),
      // word only in the work-copy folder name of cwd
      toolCall('c3', 'k3', '2026-11-25T11:00:00Z', 'Bash', { command: 'ls' }, wt),
      { ...hookCut('c3', 'k3c', '2026-11-25T11:00:11Z', 'PreToolUse:Bash', GUARD), cwd: wt },
      // nowhere
      toolCall('c4', 'k4', '2026-11-25T12:00:00Z', 'Bash', { command: 'ls -la' }, main),
      hookCut('c4', 'k4c', '2026-11-25T12:00:11Z', 'PreToolUse:Bash', GUARD, { timeoutMs: 20000 }),
      // owner guard: inside and outside a work copy
      toolCall('w1', 'k5', '2026-11-25T13:00:00Z', 'Write', { file_path: `${wt}\\a.txt` }, main),
      hookCut('w1', 'k5c', '2026-11-25T13:00:11Z', 'PreToolUse:Write', OWNER),
      toolCall('w2', 'k6', '2026-11-25T13:01:00Z', 'Edit', { file_path: 'C:/x/y.txt' }, main),
      hookCut('w2', 'k6c', '2026-11-25T13:01:11Z', 'PreToolUse:Edit', OWNER),
    ]),
  );
  writeFileSync(
    join(root, '-Users-user-elsewhere', 'b.jsonl'),
    jsonl([hookCut('z', 'zc', '2026-11-25T09:00:00Z', 'PreToolUse:Bash', GUARD)]),
  );
  return root;
}

test('--dir-match walks only project folders whose name holds the text, any case, and prints found and read', () => {
  const root = splitFixture();
  const all = JSON.parse(runTool(['--dir', root, '--json']).out);
  assert.equal(all.filesFound, 2);
  const only = JSON.parse(runTool(['--dir', root, '--dir-match', 'vetapp', '--json']).out);
  assert.equal(only.filesFound, 1, 'the other project folder is never entered');
  assert.equal(only.filesRead, 1);
  assert.equal(only.dirMatch, 'vetapp');
  assert.match(
    runTool(['--dir', root, '--dir-match', 'VETAPP']).out,
    /1 transcript file\(s\) \(found 1, read 1\)/,
  );
  assert.equal(runTool(['--dir', root, '--dir-match', '']).code, 2);
});

test('the age filter counts a skipped file as found but not read', () => {
  const root = splitFixture();
  const old = new Date('2026-10-01T00:00:00Z');
  utimesSync(join(root, '-Users-user-Hobby-VetApp', 'a.jsonl'), old, old);
  const r = JSON.parse(
    runTool(['--dir', root, '--dir-match', 'vetapp', '--since', '2026-11-20', '--json']).out,
  );
  assert.equal(r.filesFound, 1);
  assert.equal(r.filesRead, 0);
  assert.equal(r.hooks.length, 0);
});

test('per-day counts and timeoutMs per hook', () => {
  const root = splitFixture();
  const r = JSON.parse(runTool(['--dir', root, '--dir-match', 'vetapp', '--json']).out);
  const g = r.hooks.find((h) => h.hook === GUARD);
  assert.deepEqual(g.perDay, { '2026-11-24': 2, '2026-11-25': 2 });
  assert.deepEqual(g.timeoutMs, [10000, 20000], 'several values are all listed');
  const text = runTool(['--dir', root, '--dir-match', 'vetapp']).out;
  assert.match(text, /per day \(UTC\): 2026-11-24 2, 2026-11-25 2/);
  assert.match(text, /timeoutMs: 10000, 20000/);
});

test('guard cut-offs split by trigger word and by file path, with the call text from the tool_use id', () => {
  const root = splitFixture();
  const r = JSON.parse(runTool(['--dir', root, '--dir-match', 'vetapp', '--calls', '--json']).out);
  const g = r.hooks.find((h) => h.hook === GUARD);
  assert.deepEqual(g.triggerWordSplit, {
    command: 1,
    descriptionOrFolderOnly: 2,
    nowhere: 1,
    noCallText: 0,
  });
  assert.deepEqual(
    g.calls.map((c) => c.text),
    ['git push origin x', 'ls', 'ls', 'ls -la'],
  );
  const owner = r.hooks.filter((h) => h.hook === OWNER);
  const inside = owner.reduce((n, h) => n + h.pathSplit.insideWorktrees, 0);
  const outside = owner.reduce((n, h) => n + h.pathSplit.outsideWorktrees, 0);
  assert.deepEqual([inside, outside], [1, 1]);
  assert.match(owner.find((h) => h.tool === 'Write').calls[0].text, /a\.txt$/);
  const text = runTool(['--dir', root, '--dir-match', 'vetapp']).out;
  assert.match(
    text,
    /in the command 1, only in the description or work-copy folder name 2, nowhere 1/,
  );
  assert.match(text, /inside \.claude\/worktrees\/ 1, outside 1/);
});

test('--durations: count, p50, p90, max, timedOut and the split by hook name', () => {
  const root = mkdtempSync(join(tmpdir(), 'mhc-dur-'));
  const cmd = 'node "$CLAUDE_PROJECT_DIR/scripts/hooks/apply-session-cpu-class.mjs"';
  const recs = [];
  for (let i = 1; i <= 10; i += 1) {
    const name = i <= 6 ? 'SessionStart:startup' : 'SessionStart:clear';
    recs.push(success(`d${i}`, '2026-11-26T10:00:00Z', name, cmd, i * 100));
  }
  recs.push(success('o1', '2026-11-26T10:00:00Z', 'SessionStart:startup', 'other.sh', 9999));
  recs.push(hookCut('x', 'dc', '2026-11-26T10:01:00Z', 'SessionStart:clear', cmd));
  writeFileSync(join(root, 'd.jsonl'), jsonl(recs));
  const r = JSON.parse(
    runTool(['--dir', root, '--durations', 'CPU-class', '--durations', 'other.sh', '--json']).out,
  );
  const d = r.durations.find((x) => x.match === 'CPU-class');
  assert.equal(d.successRecords, 10);
  assert.deepEqual([d.p50, d.p90, d.max], [500, 900, 1000]);
  assert.equal(d.timedOutRecords, 1, 'the cancelled record with timedOut true is counted');
  assert.deepEqual(d.byHookName, { 'SessionStart:clear': 4, 'SessionStart:startup': 6 });
  assert.deepEqual(d.timeoutMs, [10000]);
  assert.equal(r.durations.find((x) => x.match === 'other.sh').successRecords, 1);
  const text = runTool(['--dir', root, '--durations', 'cpu-class']).out;
  assert.match(
    text,
    /successful runs 10 .*p50 500, p90 900, max 1000 ms; records with timedOut true: 1/,
  );
  assert.match(text, /by hook name: SessionStart:clear 4, SessionStart:startup 6/);
  assert.deepEqual(JSON.parse(runTool(['--dir', root, '--json']).out).durations, []);
});

test('review c0f3c9: a null or missing durationMs or timeoutMs is not counted as 0 ms', () => {
  const root = mkdtempSync(join(tmpdir(), 'mhc-null-'));
  const cmd = 'bash park-master-dirt-on-stop.sh';
  writeFileSync(
    join(root, 'n.jsonl'),
    jsonl([
      success('n1', '2026-11-26T10:00:00Z', 'Stop', cmd, 700),
      success('n2', '2026-11-26T10:00:01Z', 'Stop', cmd, null),
      success('n3', '2026-11-26T10:00:02Z', 'Stop', cmd, undefined),
      hookCut('x', 'nc', '2026-11-26T10:01:00Z', 'Stop', cmd, { timeoutMs: null }),
      hookCut('y', 'nd', '2026-11-26T10:02:00Z', 'Stop', cmd, {
        timeoutMs: null,
        durationMs: null,
      }),
    ]),
  );
  const cut = JSON.parse(runTool(['--dir', root, '--json']).out).hooks.find((h) => h.hook === cmd);
  assert.equal(cut.cutOffs, 2);
  assert.deepEqual(
    [cut.durationMs.min, cut.durationMs.max],
    [10500, 10500],
    'a cut-off with a null durationMs is not a 0 ms run',
  );
  const r = JSON.parse(runTool(['--dir', root, '--durations', 'park-master', '--json']).out);
  const d = r.durations.find((x) => x.match === 'park-master');
  assert.equal(d.successRecords, 3);
  assert.equal(d.withDuration, 1, 'only the record with a real duration is a measurement');
  assert.deepEqual([d.p50, d.max], [700, 700]);
  assert.deepEqual(d.timeoutMs, []);
  assert.deepEqual(r.hooks.find((h) => h.hook === cmd).timeoutMs, []);
});
