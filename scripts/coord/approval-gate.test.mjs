// New name-paired suite for the approval-gate module; all git mutations use isolated origins.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeIsolatedRepo, runTool } from '../test-helpers/isolated-plan-repo.mjs';
import {
  main,
  parseGates,
  payloadSha256,
  runtime,
  sha256,
  validateRecord,
} from './approval-gate.mjs';
import { admissionBlockers, approvalGateParkLine } from './plan-record.mjs';
// front-door-ok: plan 8627 reads the parked body with the reader the lane gate itself uses
import { missingWhyLines } from './plan-body-state.mjs';
import { readPlanStamps } from './read-plan-stamps.mjs';
// front-door-ok: the plan prescribes the plan-store import fixture route used by plan-store-ref.test.mjs.
import {
  importPlanStore,
  planStoreWrite,
  readPlanSnapshot,
  updatePlanStoreManifest,
} from './plan-store-ref.mjs';

const FIXTURE = 'scripts/test-helpers/fixtures/approval-gate';
const FIXTURE_PLAN = `${FIXTURE}/0000-Other-approval-gate-fixture.md`;
const RECORD = `${FIXTURE}/records/1000-probe.json`;
const RECEIPT = `${FIXTURE}/records/1000-probe.applied.json`;
const BRANCH = 'worktree-1000-approval';
const NOW = Date.parse('2026-10-25T12:00:00Z');
const source = join(
  dirname(fileURLToPath(import.meta.url)),
  '../test-helpers/fixtures/approval-gate',
);
const gateSection = (id) =>
  `### ${id}\nkind: approval-gate-fixture\nproposal: ${FIXTURE}/proposal.json\ndossier: ${FIXTURE}/dossier.html\n`;
function body(ids = ['probe']) {
  return `---\nsummary: Approval gate test\nstage: specced\nexecModel: sol\ncloudExec: true\nloop: afk\nspecReview: abc123\nadoptBranch: ${BRANCH}\napprovalGates: [${ids.join(', ')}]\n---\n\n# Approval test\n\n> 🟩 **SEED-WRITE: NO**\n> 💰 **Cost forecast:** Cash $0 · Claude $0\n\n## Approval gates\n\n${ids.map(gateSection).join('\n')}\n**Blocked-by:** ${approvalGateParkLine(ids.at(-1), BRANCH)}\n`;
}
function json(repo, path) {
  return JSON.parse(readFileSync(join(repo.dir, path), 'utf8'));
}
function writeJson(repo, path, value) {
  writeFileSync(join(repo.dir, path), `${JSON.stringify(value, null, 2)}\n`);
}
function commit(repo, ...paths) {
  repo.g('add', '--', ...paths);
  repo.g('commit', '-qm', 'fixture change');
}
function makeRepo({ ids = ['probe'], record = true, branch = BRANCH, planBody = body(ids) } = {}) {
  const repo = makeIsolatedRepo({
    prefix: 'approval-gate',
    startFolder: 'waiting-operator',
    basename: '1000-Other-approval.md',
    body: planBody,
    coordConfig: {
      approvalGates: { kindsModule: `${FIXTURE}/kinds.mjs`, recordsDir: `${FIXTURE}/records` },
    },
  });
  cpSync(source, join(repo.dir, FIXTURE), { recursive: true });
  commit(repo, FIXTURE);
  repo.g('push', '-q', 'origin', 'master');
  repo.g('checkout', '-qb', branch);
  if (record) {
    for (const gate of ids) {
      const value = json(repo, `${FIXTURE}/records/0000-probe.json`);
      value.plan = '1000';
      value.gate = gate;
      value.proposal.branchSha = repo.g('rev-parse', 'HEAD').trim();
      writeJson(repo, `${FIXTURE}/records/1000-${gate}.json`, value);
    }
    commit(repo, `${FIXTURE}/records`);
  }
  repo.g('push', '-qu', 'origin', branch);
  return repo;
}
// Appends kind options to the copied fixture registry (as the default-expiry test does).
function patchKind(repo, lines) {
  writeFileSync(
    join(repo.dir, FIXTURE, 'kinds.mjs'),
    `${readFileSync(join(source, 'kinds.mjs'), 'utf8')}\n${lines}\n`,
  );
}
async function invoke(
  repo,
  args,
  {
    held = false,
    rejectPush = false,
    rejectEdit = false,
    rejectFetch = false,
    afterMoveSnapshot,
  } = {},
) {
  const calls = [],
    logs = [];
  // This helper represents the attended local environment, independently of the
  // host running the suite. Remote behavior has its own explicit subprocess test.
  const remote = process.env.CLAUDE_CODE_REMOTE;
  delete process.env.CLAUDE_CODE_REMOTE;
  const run = (file, argv, options) => {
    calls.push({ file, argv });
    if (
      file === process.execPath &&
      /(?:claim-plan|move-plan|edit-plan|release-claim)\.mjs$/.test(argv[0])
    ) {
      if (argv[0].endsWith('claim-plan.mjs'))
        return { status: 0, stdout: JSON.stringify({ held }) };
      if (argv[0].endsWith('edit-plan.mjs')) {
        calls.at(-1).body = readFileSync(argv[argv.indexOf('--body') + 1], 'utf8');
        if (rejectEdit) return { status: 1, stderr: 'stale base' };
      }
      return {
        status: 0,
        stdout: argv[0].endsWith('release-claim.mjs') ? '{"released":true}' : '',
      };
    }
    if (rejectPush && file === 'git' && argv[0] === 'push')
      return { status: 1, stderr: 'push refused' };
    if (rejectFetch && file === 'git' && argv[0] === 'fetch')
      return { status: 1, stderr: 'fetch refused' };
    return spawnSync(file, argv, options);
  };
  try {
    const code = await main(args, {
      root: repo.dir,
      run,
      log: (value) => logs.push(value),
      now: NOW,
      afterMoveSnapshot,
    });
    return { code, calls, output: logs.join('\n') };
  } catch (error) {
    return { code: 1, calls, output: `${logs.join('\n')}\n${error.message}`, error };
  } finally {
    if (remote !== undefined) process.env.CLAUDE_CODE_REMOTE = remote;
  }
}
function assertNoApply(repo) {
  assert.equal(existsSync(join(repo.dir, '.scratch/approval-gate-fixture-result.json')), false);
}

test('canonical gate declarations agree with the board reader, including inline comments and CRLF', () => {
  assert.deepEqual(
    parseGates(body(['first', 'second'])).map((g) => g.id),
    ['first', 'second'],
  );
  for (const text of [body(), body().replace('[probe]', '[probe] # comment')]) {
    for (const content of [text, text.replace(/\n/g, '\r\n')]) {
      assert.equal(readPlanStamps(content).approvalGates, '[probe]');
      assert.equal(parseGates(content)[0].id, 'probe');
    }
  }
  assert.throws(() => parseGates(body(['probe', 'probe'])), /INVALID_GATES/);
  for (const text of [
    body().replace('approvalGates: [probe]', 'approvalGates:\n  - probe'),
    body().replace('approvalGates: [probe]', 'approvalGates:\n- probe'),
    body().replace('approvalGates: [probe]', 'approvalGates: probe'),
  ])
    assert.throws(() => parseGates(text), /INVALID_GATES:.*flow list approvalGates: \[a, b\]/);
  for (const text of [
    body().replace('### probe', '### Gate probe'),
    body().replace('### probe', '### `probe`'),
    body().replace('### probe\n', ''),
    `${body()}\n## Approval gates\n${gateSection('probe')}`,
    body().replace('kind: approval-gate-fixture', '- **kind**: `approval-gate-fixture`'),
  ])
    assert.throws(() => parseGates(text), /INVALID_GATE/);
});

test('gate ids must be lowercase in declarations and headings, with exact matching', () => {
  for (const text of [
    body().replace('[probe]', '[Probe]'),
    body().replace('### probe', '### Probe'),
    body(['Probe']),
    body(['first', 'Probe']),
    body().replace('[probe]', '[Probe] # Comment'),
    body().replace('[probe]', '[Probe]').replace(/\n/g, '\r\n'),
  ])
    assert.throws(() => parseGates(text), /INVALID_GATE_ID: Probe: gate ids must be lowercase/);
  assert.throws(
    () => parseGates(body().replace('### probe', '### other')),
    /INVALID_GATES: need one ### <gate-id> subsection per declared gate/,
  );
});

test('CLI uses shared flag forms and rejects malformed options before git reads', async (t) => {
  for (const options of [
    ['--unknown'],
    ['--gate'],
    ['--gate='],
    ['--gate', '--decisions'],
    ['--gate', 'bad.id'],
    ['--decisions', '--oops'],
    ['--decisions', 'file.json'],
    ['--approve-recommended'],
    ['extra'],
  ]) {
    await assert.rejects(
      main(['status', '1000', ...options], {
        run: () => {
          assert.fail('must not read git');
        },
      }),
      /USAGE/,
    );
  }
  for (const flag of ['gate', 'decisions', 'approve-recommended']) {
    const forms =
      flag === 'approve-recommended'
        ? [[`--${flag}`]]
        : [[`--${flag}`, 'probe'], [`--${flag}=other`]];
    for (const first of forms)
      for (const second of forms)
        await assert.rejects(
          main(['status', '1000', ...first, ...second], {
            run: () => {
              assert.fail('must not read git');
            },
          }),
          { message: new RegExp(`^REPEATED_FLAG: --${flag} may only be provided once$`) },
        );
  }
  const repo = makeRepo();
  t.after(repo.cleanup);
  const status = await invoke(repo, ['status', '1000', '--gate=probe']);
  assert.equal(status.code, 0, status.output);
  assert.match(status.output, /probe: approved; branch: worktree-1000-approval/);
});

test('apply refuses HEAD behind or diverged from the gate branch before spawning an applier', async (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  repo.g('checkout', '-q', 'master');
  writeFileSync(
    join(repo.dir, FIXTURE, 'kinds.mjs'),
    `${readFileSync(join(source, 'kinds.mjs'), 'utf8')}
fixtureKind.items = () => { throw new Error('GATE_INSPECTED_BEFORE_BRANCH_CHECK'); };
`,
  );
  const behind = await invoke(repo, ['apply', '1000', '--gate', 'probe']);
  assert.equal(behind.code, 1);
  assert.match(behind.output, /APPLY_BRANCH_NOT_CONTAINED.*worktree-1000-approval/);
  assertNoApply(repo);
  repo.g('checkout', '-qb', 'divergent');
  writeFileSync(join(repo.dir, 'unrelated.txt'), 'divergent change');
  commit(repo, 'unrelated.txt');
  const diverged = await invoke(repo, ['apply', '1000', '--gate', 'probe']);
  assert.equal(diverged.code, 1);
  assert.match(diverged.output, /APPLY_BRANCH_NOT_CONTAINED/);
  assertNoApply(repo);
  for (const res of [behind, diverged])
    assert.ok(!res.calls.some((c) => c.argv[0]?.endsWith('applier.mjs')));
});

test('apply accepts another checkout whose HEAD descends from the gate branch tip', async (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  repo.g('checkout', '-qb', 'descendant');
  writeFileSync(join(repo.dir, 'unrelated.txt'), 'descendant change');
  commit(repo, 'unrelated.txt');
  const res = await invoke(repo, ['apply', '1000', '--gate', 'probe']);
  assert.equal(res.code, 0, res.output);
  assert.match(res.output, /APPLIED: 2; held: 0/);
});

test('apply fetches only the gate branch and refuses its current checkout behind the remote tip', async (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const before = repo.g('rev-parse', 'HEAD').trim();
  repo.g('checkout', '-qb', 'remote-writer');
  writeFileSync(join(repo.dir, 'remote-change.txt'), 'new remote commit');
  commit(repo, 'remote-change.txt');
  const remoteTip = repo.g('rev-parse', 'HEAD').trim();
  repo.g('push', '-q', 'origin', `HEAD:refs/heads/${BRANCH}`);
  repo.g('checkout', '-q', BRANCH);
  // A stale tracking ref must not let the current local branch validate itself.
  repo.g('update-ref', `refs/remotes/origin/${BRANCH}`, before);
  const res = await invoke(repo, ['apply', '1000', '--gate', 'probe']);
  assert.equal(res.code, 1);
  assert.match(res.output, /APPLY_BRANCH_NOT_CONTAINED/);
  assert.ok(res.output.includes(remoteTip), res.output);
  assert.deepEqual(
    res.calls.filter((c) => c.file === 'git' && c.argv[0] === 'fetch').map((c) => c.argv),
    [['fetch', '--quiet', 'origin', `+refs/heads/${BRANCH}:refs/remotes/origin/${BRANCH}`]],
  );
  assert.equal(repo.g('rev-parse', 'HEAD').trim(), before);
  assert.equal(repo.g('rev-parse', `origin/${BRANCH}`).trim(), remoteTip);
  assertNoApply(repo);
  assert.equal(existsSync(join(repo.dir, RECEIPT)), false);
});

test('apply refuses a failed branch fetch without trusting local refs or spawning an applier', async (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const res = await invoke(repo, ['apply', '1000', '--gate', 'probe'], { rejectFetch: true });
  assert.equal(res.code, 1);
  assert.match(res.output, /BRANCH_FETCH_FAILED: worktree-1000-approval.*fetch refused/);
  assert.ok(!res.calls.some((c) => c.argv[0] === 'merge-base'));
  assert.ok(!res.calls.some((c) => c.argv[0]?.endsWith('applier.mjs')));
  assertNoApply(repo);
  assert.equal(existsSync(join(repo.dir, RECEIPT)), false);
});

test('record schema rejects duplicate scope, unstructured decisions, and missing correction', () => {
  const record = JSON.parse(readFileSync(join(source, 'records/0000-probe.json')));
  const gate = parseGates(
    readFileSync(join(source, '0000-Other-approval-gate-fixture.md'), 'utf8'),
  )[0];
  assert.equal(validateRecord(record, { plan: '0000', gate }).schema, 'approval-record-v1');
  for (const mutate of [
    (r) => r.items.push(r.items[0]),
    (r) => {
      r.items[0].decision = 'yes';
    },
    (r) => {
      r.items[0].decision = 'correct';
    },
  ]) {
    const copy = structuredClone(record);
    mutate(copy);
    assert.throws(() => validateRecord(copy, { plan: '0000', gate }), /INVALID_RECORD/);
  }
});

test('apply refuses no record and changes no inputs', async (t) => {
  const repo = makeRepo({ record: false });
  t.after(repo.cleanup);
  const before = readFileSync(join(repo.dir, `${FIXTURE}/state.json`), 'utf8');
  const res = await invoke(repo, ['apply', '1000', '--gate', 'probe']);
  assert.equal(res.code, 1);
  assert.match(res.output, /NO_RECORD/);
  assertNoApply(repo);
  assert.equal(readFileSync(join(repo.dir, `${FIXTURE}/state.json`), 'utf8'), before);
});

test('apply refuses a proposal sha mismatch before any applier', async (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const p = json(repo, `${FIXTURE}/proposal.json`);
  p.items[0].payload.value++;
  writeJson(repo, `${FIXTURE}/proposal.json`, p);
  commit(repo, `${FIXTURE}/proposal.json`);
  const res = await invoke(repo, ['apply', '1000', '--gate', 'probe']);
  assert.equal(res.code, 1);
  assert.match(res.output, /PROPOSAL_SHA_MISMATCH/);
  assertNoApply(repo);
});

test('partial apply recovers through held-only proposal, fresh approval, and completed apply', async (t) => {
  const repo = cutoverRepo(t, { record: true });
  const state = json(repo, `${FIXTURE}/state.json`);
  state.beta.version = 2;
  writeJson(repo, `${FIXTURE}/state.json`, state);
  const res = await invoke(repo, ['apply', '1000', '--gate', 'probe']);
  assert.equal(res.code, 1);
  assert.match(res.output, /HELD_FINGERPRINT_CHANGED: Example Beta/);
  assert.deepEqual(
    json(repo, '.scratch/approval-gate-fixture-result.json').map((i) => i.id),
    ['alpha'],
  );
  assert.deepEqual(json(repo, RECEIPT).held, ['beta']);
  const consumedRecordSha = json(repo, RECEIPT).recordSha256;
  commit(repo, RECEIPT, `${FIXTURE}/state.json`);
  const status = await invoke(repo, ['status', '1000']);
  assert.equal(status.code, 0, status.output);
  assert.equal(status.output, `probe: stale (ITEMS_HELD); held: beta; branch: ${BRANCH}`);
  const proposal = json(repo, `${FIXTURE}/proposal.json`);
  proposal.items = proposal.items.filter((item) => item.id === 'beta');
  proposal.items[0].seedSha256 = payloadSha256(state.beta);
  writeJson(repo, `${FIXTURE}/proposal.json`, proposal);
  writeFileSync(join(repo.dir, `${FIXTURE}/dossier.html`), '<p>Review Example Beta again</p>');
  commit(repo, `${FIXTURE}/proposal.json`, `${FIXTURE}/dossier.html`);
  const changed = await invoke(repo, ['status', '1000']);
  assert.equal(changed.code, 0, changed.output);
  assert.equal(changed.output, `probe: awaiting-approval; branch: ${BRANCH}`);
  const premature = await invoke(repo, ['apply', '1000', '--gate', 'probe']);
  assert.equal(premature.code, 1);
  assert.match(premature.output, /NO_RECORD/);
  assert.ok(!premature.calls.some((call) => call.argv[0]?.endsWith('applier.mjs')));
  assert.equal(json(repo, RECEIPT).recordSha256, consumedRecordSha);

  const parked = await invoke(repo, ['park', '1000', '--gate', 'probe']);
  assert.equal(parked.code, 0, parked.output);
  const recorded = await invoke(repo, [
    'record',
    '1000',
    '--gate',
    'probe',
    '--approve-recommended',
  ]);
  assert.equal(recorded.code, 0, recorded.output);
  repo.g('merge', '--ff-only', `origin/${BRANCH}`);
  const freshRecord = json(repo, RECORD);
  assert.deepEqual(
    freshRecord.items.map((item) => item.id),
    ['beta'],
  );
  assert.equal(
    freshRecord.proposal.sha256,
    sha256(readFileSync(join(repo.dir, `${FIXTURE}/proposal.json`))),
  );
  const approved = await invoke(repo, ['status', '1000']);
  assert.equal(approved.code, 0, approved.output);
  assert.equal(approved.output, `probe: approved; branch: ${BRANCH}`);

  const applied = await invoke(repo, ['apply', '1000', '--gate', 'probe']);
  assert.equal(applied.code, 0, applied.output);
  assert.match(applied.output, /APPLIED: 1; held: 0/);
  assert.deepEqual(
    json(repo, '.scratch/approval-gate-fixture-result.json').map((item) => item.id),
    ['beta'],
  );
  assert.deepEqual(json(repo, RECEIPT).held, []);
  assert.notEqual(json(repo, RECEIPT).recordSha256, consumedRecordSha);
  commit(repo, RECEIPT);
  const done = await invoke(repo, ['status', '1000']);
  assert.equal(done.code, 0, done.output);
  assert.equal(done.output, `probe: applied; branch: ${BRANCH}`);
});

test('changed proposal without a receipt for the current record stays stale, including changed item scope', async (t) => {
  for (const receiptKind of ['none', 'other-record', 'incomplete']) {
    const repo = makeRepo();
    t.after(repo.cleanup);
    if (receiptKind !== 'none') {
      writeJson(repo, RECEIPT, {
        schema: 'approval-apply-v1',
        recordSha256:
          receiptKind === 'other-record'
            ? '0'.repeat(64)
            : sha256(readFileSync(join(repo.dir, RECORD))),
        appliedAt: new Date(NOW).toISOString(),
        applied: receiptKind === 'incomplete' ? ['alpha'] : ['alpha', 'beta'],
        held: [],
      });
      commit(repo, RECEIPT);
    }
    const proposal = json(repo, `${FIXTURE}/proposal.json`);
    proposal.items = proposal.items.filter((item) => item.id === 'beta');
    writeJson(repo, `${FIXTURE}/proposal.json`, proposal);
    commit(repo, `${FIXTURE}/proposal.json`);
    const status = await invoke(repo, ['status', '1000']);
    assert.equal(status.code, 0, status.output);
    assert.equal(
      status.output,
      `probe: stale (PROPOSAL_SHA_MISMATCH); branch: ${BRANCH}`,
      receiptKind,
    );
    const apply = await invoke(repo, ['apply', '1000', '--gate', 'probe']);
    assert.equal(apply.code, 1);
    assert.match(apply.output, /PROPOSAL_SHA_MISMATCH/);
    assertNoApply(repo);
  }
});

test('a new proposal after a completed apply awaits approval even if the consumed record has expired', async (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const applied = await invoke(repo, ['apply', '1000', '--gate', 'probe']);
  assert.equal(applied.code, 0, applied.output);
  commit(repo, RECEIPT);
  assert.equal(
    (await invoke(repo, ['status', '1000'])).output,
    `probe: applied; branch: ${BRANCH}`,
  );
  const record = json(repo, RECORD);
  record.recordedAt = '1900-01-01T00:00:00Z';
  writeJson(repo, RECORD, record);
  const receipt = json(repo, RECEIPT);
  receipt.recordSha256 = sha256(readFileSync(join(repo.dir, RECORD)));
  writeJson(repo, RECEIPT, receipt);
  const proposal = json(repo, `${FIXTURE}/proposal.json`);
  proposal.items[0].payload.value++;
  writeJson(repo, `${FIXTURE}/proposal.json`, proposal);
  commit(repo, RECORD, RECEIPT, `${FIXTURE}/proposal.json`);
  const status = await invoke(repo, ['status', '1000']);
  assert.equal(status.code, 0, status.output);
  assert.equal(status.output, `probe: awaiting-approval; branch: ${BRANCH}`);
});

test('all changed fingerprints write a held receipt without an applier and make committed status stale', async (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const state = json(repo, `${FIXTURE}/state.json`);
  state.alpha.version = 2;
  state.beta.version = 2;
  writeJson(repo, `${FIXTURE}/state.json`, state);
  const before = readFileSync(join(repo.dir, `${FIXTURE}/state.json`), 'utf8');
  const res = await invoke(repo, ['apply', '1000', '--gate', 'probe']);
  assert.equal(res.code, 1);
  assert.match(res.output, /HELD_FINGERPRINT_CHANGED: Example Alpha/);
  assert.match(res.output, /HELD_FINGERPRINT_CHANGED: Example Beta/);
  assert.match(res.output, /ALL_ITEMS_HELD: alpha, beta/);
  assertNoApply(repo);
  assert.ok(!res.calls.some((call) => call.argv[0]?.endsWith('applier.mjs')));
  assert.equal(readFileSync(join(repo.dir, `${FIXTURE}/state.json`), 'utf8'), before);
  const receipt = json(repo, RECEIPT);
  assert.equal(receipt.schema, 'approval-apply-v1');
  assert.equal(receipt.recordSha256, sha256(readFileSync(join(repo.dir, RECORD))));
  assert.ok(Number.isFinite(Date.parse(receipt.appliedAt)));
  assert.deepEqual(receipt.applied, []);
  assert.deepEqual(receipt.held, ['alpha', 'beta']);
  commit(repo, RECEIPT);
  const status = await invoke(repo, ['status', '1000']);
  assert.equal(status.code, 0, status.output);
  assert.match(status.output, /probe: stale \(ITEMS_HELD\)/);
  assert.match(status.output, /; held: alpha, beta; branch:/);
  const retry = await invoke(repo, ['apply', '1000', '--gate', 'probe']);
  assert.equal(retry.code, 1);
  assert.match(retry.output, /ITEMS_HELD/);
  assert.ok(!retry.calls.some((call) => call.argv[0]?.endsWith('applier.mjs')));
  const record = json(repo, RECORD);
  record.recordedAt = '1900-01-01T00:00:00Z';
  writeJson(repo, RECORD, record);
  receipt.recordSha256 = sha256(readFileSync(join(repo.dir, RECORD)));
  writeJson(repo, RECEIPT, receipt);
  commit(repo, RECORD, RECEIPT);
  const expired = await invoke(repo, ['status', '1000']);
  assert.match(expired.output, /probe: stale \(RECORD_EXPIRED\)/);
  assert.doesNotMatch(expired.output, /; held:/);
});

test('dry-run mismatch refuses the entire selected scope', async (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  mkdirSync(join(repo.dir, '.scratch'), { recursive: true });
  writeJson(repo, '.scratch/approval-gate-fixture-dry.json', [
    { id: 'alpha', payload: { value: 999 } },
    { id: 'beta', payload: { value: 22 } },
  ]);
  const res = await invoke(repo, ['apply', '1000', '--gate', 'probe']);
  assert.equal(res.code, 1);
  assert.match(res.output, /DRY_RUN_MISMATCH/);
  assertNoApply(repo);
  assert.equal(existsSync(join(repo.dir, RECEIPT)), false);
});

test('status reports all five states from branch blobs, ignoring working-file replacements', async (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  assert.match((await invoke(repo, ['status', '1000'])).output, /probe: approved/);
  const result = await invoke(repo, ['apply', '1000', '--gate', 'probe']);
  assert.equal(result.code, 0, result.output);
  // Until the result receipt is committed, git still says approved.
  assert.match((await invoke(repo, ['status', '1000'])).output, /probe: approved/);
  commit(repo, RECEIPT);
  assert.match((await invoke(repo, ['status', '1000'])).output, /probe: applied/);
  const r = json(repo, RECORD);
  r.dossier.sha256 = '0'.repeat(64);
  writeJson(repo, RECORD, r);
  commit(repo, RECORD);
  assert.match(
    (await invoke(repo, ['status', '1000'])).output,
    /probe: stale.*DOSSIER_SHA_MISMATCH/,
  );
  repo.g('rm', '-q', RECORD);
  repo.g('commit', '-qm', 'remove record');
  assert.match((await invoke(repo, ['status', '1000'])).output, /probe: awaiting-approval/);
  repo.g('rm', '-q', `${FIXTURE}/proposal.json`);
  repo.g('commit', '-qm', 'remove proposal');
  assert.match((await invoke(repo, ['status', '1000'])).output, /probe: needs-proposal/);
});

test('status and record work from master with no plan worktree; record is one branch-only plumbing commit', async (t) => {
  const repo = cutoverRepo(t, { cutAfter: true });
  const tip = repo.g('rev-parse', BRANCH).trim();
  setBoardPlan(
    repo,
    'waiting-operator',
    (text) => text + `\n## Approval gate probe\n\nBranch: ${BRANCH}\n`,
  );
  repo.g('checkout', '-q', 'master');
  const master = repo.g('rev-parse', 'HEAD').trim();
  const index = repo.g('write-tree').trim();
  // Master has no approval record; status follows the adopt branch instead.
  assert.match(
    (await invoke(repo, ['status', '1000'])).output,
    /awaiting-approval; branch: worktree-1000-approval/,
  );
  // A fresh sitting need not have fetched the execution branch previously.
  repo.g('update-ref', '-d', `refs/remotes/origin/${BRANCH}`);
  const res = await invoke(repo, ['record', '1000', '--gate', 'probe', '--approve-recommended']);
  assert.equal(res.code, 0, res.output);
  assert.match(res.output, /Example Alpha.*approve/);
  const after = repo.g('rev-parse', `origin/${BRANCH}`).trim();
  assert.equal(repo.g('rev-parse', `${after}^`).trim(), tip);
  assert.deepEqual(
    repo.g('diff-tree', '--no-commit-id', '--name-only', '-r', after).trim().split('\n'),
    [RECORD],
  );
  assert.equal(repo.g('rev-parse', 'HEAD').trim(), master);
  assert.equal(repo.g('rev-parse', 'origin/master').trim(), master);
  assert.equal(repo.g('write-tree').trim(), index);
  assert.equal(existsSync(join(repo.dir, RECORD)), false);
  assert.equal((repo.g('worktree', 'list', '--porcelain').match(/^worktree /gm) ?? []).length, 1);
  assert.equal(repo.g('rev-list', '--count', `${tip}..${after}`).trim(), '1');
  const value = JSON.parse(repo.g('show', `${after}:${RECORD}`));
  assert.equal(value.proposal.branchSha, tip);
  assert.equal(value.proposal.sha256, sha256(repo.g('show', `${tip}:${FIXTURE}/proposal.json`)));
  assert.ok(res.calls.some((c) => c.file === 'git' && c.argv[0] === 'update-index'));
  assert.ok(res.calls.some((c) => c.file === 'git' && c.argv[0] === 'commit-tree'));
  assert.ok(
    !res.calls.some(
      (c) => c.file === 'git' && ['commit', 'worktree', 'checkout'].includes(c.argv[0]),
    ),
  );
  assert.equal(readPlanSnapshot(repo.dir).readPlan('1000').statusFolder, 'ready');
});

const recordArgs = ['record', '1000', '--gate', 'probe', '--approve-recommended'];

function setBoardPlan(repo, folder, transform = (text) => text) {
  return planStoreWrite(repo.dir, {
    message: 'fixture board change',
    tool: 'fixture',
    refresh: false,
    mutate: (reader) => {
      const oldPath = reader.io
        .list('docs/superpowers/plans', { recursive: true })
        .find((path) => path.endsWith('/1000-Other-approval.md'));
      const newPath = `docs/superpowers/plans/${folder}/1000-Other-approval.md`;
      return { [oldPath]: null, [newPath]: transform(reader.read(oldPath)) };
    },
  }).publishedSha;
}

function branchRecord(repo) {
  const tip = repo.g('rev-parse', `origin/${BRANCH}`).trim();
  return { tip, blob: repo.g('rev-parse', `${tip}:${RECORD}`).trim() };
}

function assertPublished(repo, result, parent) {
  const { tip, blob } = branchRecord(repo);
  assert.match(result.output, new RegExp(`RECORDED: ${tip} on ${BRANCH}`));
  assert.match(blob, /^[0-9a-f]{40}$/);
  assert.equal(repo.g('rev-parse', `${tip}^`).trim(), parent);
  return { tip, blob };
}

test('record succeeds when authority is already ready in a subfolder', async (t) => {
  const repo = cutoverRepo(t);
  const boardTip = setBoardPlan(repo, 'ready/infra');
  const parent = repo.g('rev-parse', `origin/${BRANCH}`).trim();
  const result = await invoke(repo, recordArgs);
  assert.equal(result.code, 0, result.output);
  assertPublished(repo, result, parent);
  const snapshot = readPlanSnapshot(repo.dir);
  assert.match(snapshot.readPlan('1000').path, /ready\/infra\//);
  assert.equal(snapshot.sha, boardTip);

  const { tip: recordCommit } = branchRecord(repo);
  repo.g('merge', '--ff-only', recordCommit);
  repo.g('commit', '--allow-empty', '-qm', 'advance the execution branch');
  repo.g('push', '-q', 'origin', BRANCH);
  const beforeRetry = branchRecord(repo);
  const retry = await invoke(repo, recordArgs);
  assert.equal(retry.code, 0, retry.output);
  assert.match(retry.output, new RegExp(`REUSED: ${recordCommit} on ${BRANCH}`));
  assert.deepEqual(branchRecord(repo), beforeRetry);
  assert.equal(readPlanSnapshot(repo.dir).sha, boardTip);
});

for (const [folder, card] of [
  ['ready/infra', 'already promoted'],
  ['parked', 'parked for later'],
  ['waiting-operator', 'different operator decision'],
]) {
  test(`record rechecks its source when authority races to ${folder}`, async (t) => {
    const repo = cutoverRepo(t);
    const parent = repo.g('rev-parse', `origin/${BRANCH}`).trim();
    let racedTip;
    const result = await invoke(repo, recordArgs, {
      // The move's read pass holds the old tip. Its write must recompute after the lease fails.
      afterMoveSnapshot: () => {
        racedTip = setBoardPlan(repo, folder, (text) =>
          text.replace(/^\*\*Blocked-by:\*\* .*$/m, `**Blocked-by:** ${card}`),
        );
      },
    });
    const { tip } = assertPublished(repo, result, parent);
    const snapshot = readPlanSnapshot(repo.dir);
    assert.equal(snapshot.sha, racedTip);
    assert.ok(snapshot.readPlan('1000').path.includes(`/${folder}/`));
    assert.ok(snapshot.readPlan('1000').text.includes(card));
    if (folder.startsWith('ready/')) {
      assert.equal(result.code, 0, result.output);
      assert.match(result.output, /READY:/);
    } else {
      assert.equal(result.code, 1, result.output);
      assert.match(result.output, new RegExp(`RECORD_PUBLISHED: ${tip}`));
      assert.match(
        result.output,
        /recover with: the operator must resolve the current lane or card/,
      );
    }
  });
}

test('a lane refusal keeps the record published and an equal retry reuses its blob and commit', async (t) => {
  const repo = cutoverRepo(t);
  const boardTip = setBoardPlan(repo, 'waiting-operator', (text) =>
    text.replace('stage: specced', 'stage: stub').replace(/^specReview: .*\n/m, ''),
  );
  const parent = repo.g('rev-parse', `origin/${BRANCH}`).trim();
  const failed = await invoke(repo, recordArgs);
  const record = assertPublished(repo, failed, parent);
  assert.equal(failed.code, 1, failed.output);
  assert.match(failed.output, /specReview/i);
  assert.match(failed.output, new RegExp(`RECORD_PUBLISHED: ${record.tip}`));
  assert.match(
    failed.output,
    /recover with: rerun record, or run node scripts\/move-plan.mjs 1000 ready/,
  );
  assert.equal(readPlanSnapshot(repo.dir).readPlan('1000').statusFolder, 'waiting-operator');
  assert.equal(readPlanSnapshot(repo.dir).sha, boardTip);

  setBoardPlan(repo, 'waiting-operator', (text) =>
    text.replace('stage: stub', 'stage: specced\nspecReview: abc123'),
  );
  const retry = await invoke(repo, recordArgs);
  assert.equal(retry.code, 0, retry.output);
  assert.match(retry.output, new RegExp(`REUSED: ${record.tip} on ${BRANCH}`));
  assert.deepEqual(branchRecord(repo), record);
  assert.equal(readPlanSnapshot(repo.dir).readPlan('1000').statusFolder, 'ready');
});

test('record publishes a fresh commit for changed decisions and for a changed proposal', async (t) => {
  const repo = cutoverRepo(t);
  const firstParent = repo.g('rev-parse', `origin/${BRANCH}`).trim();
  const first = await invoke(repo, recordArgs);
  assert.equal(first.code, 0, first.output);
  const original = assertPublished(repo, first, firstParent);
  const boardTip = readPlanSnapshot(repo.dir).sha;
  const file = `${FIXTURE}/attended-decisions.json`;
  writeJson(repo, file, { items: [{ id: 'alpha', decision: 'hold' }] });
  const args = [...recordArgs.slice(0, -1), '--decisions', file];
  const changed = await invoke(repo, args);
  assert.equal(changed.code, 0, changed.output);
  const held = assertPublished(repo, changed, original.tip);
  assert.notEqual(held.blob, original.blob);
  const heldRecord = JSON.parse(repo.g('show', `${held.tip}:${RECORD}`));
  assert.equal(heldRecord.items.find((item) => item.id === 'alpha').decision, 'hold');
  assert.equal(readPlanSnapshot(repo.dir).readPlan('1000').statusFolder, 'ready');
  assert.equal(readPlanSnapshot(repo.dir).sha, boardTip);

  repo.g('merge', '--ff-only', held.tip);
  const proposalPath = `${FIXTURE}/proposal.json`;
  const proposal = json(repo, proposalPath);
  proposal.items[0].payload.value++;
  writeJson(repo, proposalPath, proposal);
  commit(repo, proposalPath);
  repo.g('push', '-q', 'origin', BRANCH);
  const parent = repo.g('rev-parse', 'HEAD').trim();
  const revised = await invoke(repo, args);
  assert.equal(revised.code, 0, revised.output);
  const replacement = assertPublished(repo, revised, parent);
  assert.notEqual(replacement.blob, held.blob);
  assert.equal(readPlanSnapshot(repo.dir).readPlan('1000').statusFolder, 'ready');
  assert.equal(readPlanSnapshot(repo.dir).sha, boardTip);
});

test('record refuses a held claim, even when held by the caller, without publishing', async (t) => {
  const repo = makeRepo({ record: false });
  t.after(repo.cleanup);
  const res = await invoke(repo, ['record', '1000', '--gate', 'probe', '--approve-recommended'], {
    held: true,
  });
  assert.equal(res.code, 1);
  assert.match(res.output, /PLAN_CLAIMED/);
  assert.ok(!res.calls.some((c) => c.file === 'git' && c.argv[0] === 'push'));
});

test('a failed record push never re-files the plan ready and leaves master untouched', async (t) => {
  const repo = cutoverRepo(t);
  const masterTip = repo.g('rev-parse', 'origin/master');
  const branchTip = repo.g('rev-parse', `origin/${BRANCH}`);
  const boardTip = readPlanSnapshot(repo.dir).sha;
  const res = await invoke(repo, recordArgs, { rejectPush: true });
  assert.equal(res.code, 1);
  assert.match(res.output, /push refused/);
  assert.equal(repo.g('rev-parse', 'origin/master'), masterTip);
  assert.equal(repo.g('rev-parse', `origin/${BRANCH}`), branchTip);
  assert.equal(repo.g('ls-tree', `origin/${BRANCH}`, '--', RECORD).trim(), '');
  const board = readPlanSnapshot(repo.dir);
  assert.equal(board.sha, boardTip);
  assert.equal(board.readPlan('1000').statusFolder, 'waiting-operator');
});

test('default approval expiry is 14 days; expired approvals cannot apply', async (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  // Use the fixture behavior with the normal default expiry, independent of the
  // diagnostic fixture's deliberately long-lived approval.
  writeFileSync(
    join(repo.dir, FIXTURE, 'kinds.mjs'),
    `${readFileSync(join(source, 'kinds.mjs'), 'utf8')}\nfixtureKind.expiryDays = undefined;\n`,
  );
  const r = json(repo, RECORD);
  r.recordedAt = '2026-10-11T11:59:59Z';
  writeJson(repo, RECORD, r);
  commit(repo, RECORD);
  const status = await invoke(repo, ['status', '1000']);
  assert.match(status.output, /stale.*RECORD_EXPIRED/);
  const applied = await invoke(repo, ['apply', '1000', '--gate', 'probe']);
  assert.equal(applied.code, 1);
  assert.match(applied.output, /RECORD_EXPIRED/);
  assertNoApply(repo);
});

test('explicit decisions hold unspecified items and bind a structured correction payload', async (t) => {
  const repo = cutoverRepo(t);
  const decisions = `${FIXTURE}/attended-decisions.json`;
  writeJson(repo, decisions, {
    items: [{ id: 'alpha', decision: 'correct', correction: { value: 99 } }],
  });
  const res = await invoke(repo, ['record', '1000', '--gate', 'probe', '--decisions', decisions]);
  assert.equal(res.code, 0, res.output);
  const value = JSON.parse(repo.g('show', `origin/${BRANCH}:${RECORD}`));
  assert.deepEqual(
    value.items.map((i) => i.decision),
    ['correct', 'hold', 'hold'],
  );
  assert.deepEqual(value.items[0].correction, { value: 99 });
  assert.equal(value.items[0].payloadSha256, payloadSha256({ value: 99 }));
});

test('remote record is refused before any git or leaf calls (including an empty remote marker)', async (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  for (const value of ['true']) {
    const res = spawnSync(
      process.execPath,
      [
        repo.toolPath('approval-gate.mjs'),
        'record',
        '1000',
        '--gate',
        'probe',
        '--approve-recommended',
      ],
      { cwd: repo.dir, encoding: 'utf8', env: { ...process.env, CLAUDE_CODE_REMOTE: value } },
    );
    assert.equal(res.status, 1);
    assert.match(res.stderr, /REMOTE_RECORD_REFUSED/);
  }
});

test('multi-gate order blocks later work until earlier approval exists', async (t) => {
  const repo = cutoverRepo(t, { ids: ['first', 'second'] });
  const blocked = await invoke(repo, [
    'record',
    '1000',
    '--gate',
    'second',
    '--approve-recommended',
  ]);
  assert.equal(blocked.code, 1);
  assert.match(blocked.output, /GATE_ORDER: first is awaiting-approval/);
  const value = json(repo, `${FIXTURE}/records/0000-probe.json`);
  value.plan = '1000';
  value.gate = 'first';
  writeJson(repo, `${FIXTURE}/records/1000-first.json`, value);
  commit(repo, `${FIXTURE}/records/1000-first.json`);
  repo.g('push', '-q', 'origin', BRANCH);
  const allowed = await invoke(repo, [
    'record',
    '1000',
    '--gate',
    'second',
    '--approve-recommended',
  ]);
  assert.equal(allowed.code, 0, allowed.output);
});

test('park publishes before edit, then moves, then releases; captures the read master blob sha', async (t) => {
  const repo = makeRepo({ record: false });
  t.after(repo.cleanup);
  const base = repo.g('rev-parse', `origin/master:${repo.srcRel}`).trim();
  const res = await invoke(repo, ['park', '1000', '--gate', 'probe']);
  assert.equal(res.code, 0, res.output);
  const events = res.calls.filter(
    (c) =>
      (c.file === 'git' && c.argv[0] === 'push') ||
      (c.file === process.execPath &&
        /(?:edit-plan|move-plan|release-claim)\.mjs$/.test(c.argv[0])),
  );
  assert.deepEqual(
    events.map((c) => (c.file === 'git' ? 'push' : c.argv[0].split(/[\\/]/).at(-1))),
    ['push', 'edit-plan.mjs', 'move-plan.mjs', 'release-claim.mjs'],
  );
  assert.equal(events[1].argv.at(-1), base);
  assert.match(events[1].body, /## Approval gate probe/);
  assert.match(events[1].body, /^Branch: worktree-1000-approval$/m);
  assert.match(events[1].body, /Example Alpha \(alpha\): approve/);
  // 8627: the card park writes the three lines, so it passes the lane gate with the switch on.
  assert.deepEqual(missingWhyLines(events[1].body), []);
  assert.match(events[1].body, /\*\*What you do:\*\* .*dossier\.html/);
  assert.deepEqual(
    admissionBlockers(events[1].body, { to: 'waiting-operator', requireWhySection: true }).filter(
      (b) => b.code === 'why-section',
    ),
    [],
  );
  assert.ok(
    events[2].argv.includes(
      '[axis: data-ruling] Review approval gate probe on worktree-1000-approval; record the decisions.',
    ),
  );
  assert.deepEqual(events[2].argv.slice(-2), ['--unblock', 'decision']);
  assert.deepEqual(events[3].argv.slice(1), ['release', '1000']);
});

function cutoverRepo(t, { cutAfter = false, ...options } = {}) {
  const repo = makeRepo({ record: false, ...options });
  t.after(repo.cleanup);
  repo.g('checkout', '-q', 'master');
  const config = json(repo, 'coord.config.json');
  config.planStore = { ...config.planStore, authority: 'coord/plans' };
  writeJson(repo, 'coord.config.json', config);
  commit(repo, 'coord.config.json');
  repo.g('push', '-q', 'origin', 'master');
  importPlanStore(repo.dir, {
    ready: true,
    codeLandSha: repo.g('rev-parse', 'master').trim(),
  });
  updatePlanStoreManifest(repo.dir, { phase2Complete: true, evidence: { fixture: true } });
  repo.g('rm', '-r', '--', 'docs/superpowers/plans');
  repo.g('commit', '-qm', 'retire plan projections');
  repo.g('push', '-q', 'origin', 'master');
  if (cutAfter) {
    repo.g('branch', '-D', BRANCH);
    repo.g('checkout', '-qb', BRANCH);
    const planPath = readPlanSnapshot(repo.dir).readPlan('1000').path;
    planStoreWrite(repo.dir, {
      message: 'first park has no branch locator yet',
      tool: 'fixture',
      refresh: false,
      mutate: (reader) => ({
        [planPath]: reader.read(planPath).replace(`adoptBranch: ${BRANCH}\n`, ''),
      }),
    });
  } else {
    repo.g('checkout', '-q', BRANCH);
    repo.g('merge', '--no-ff', '-qm', 'merge cutover master', 'origin/master');
  }
  repo.g('push', '-q', 'origin', BRANCH);
  assert.equal(
    repo.g('ls-tree', '-r', '--name-only', 'HEAD', '--', 'docs/superpowers/plans').trim(),
    '',
  );
  assert.equal(readPlanSnapshot(repo.dir).source, 'plans');
  return repo;
}

test('plans-store verbs resolve a plan after its branch merges cutover master', async (t) => {
  const repo = cutoverRepo(t);
  for (const [verb, options, expected] of [
    ['status', {}, /probe: awaiting-approval/],
    ['park', { rejectEdit: true }, /stale base/],
    ['record', { held: true }, /PLAN_CLAIMED: 1000/],
    ['apply', {}, /NO_RECORD: probe/],
  ]) {
    await t.test(verb, async () => {
      const args = [verb, '1000', '--gate', 'probe'];
      if (verb === 'record') args.push('--approve-recommended');
      const res = await invoke(repo, args, options);
      assert.match(res.output, expected);
      assert.equal(res.code, verb === 'status' ? 0 : 1, res.output);
    });
  }
});

test('first park resolves a plans-store plan on a branch cut after cutover', async (t) => {
  const repo = cutoverRepo(t, { cutAfter: true });
  const res = await invoke(repo, ['park', '1000', '--gate', 'probe']);
  assert.equal(res.code, 0, res.output);
  assert.match(res.output, /PARKED: 1000\/probe/);
  const edit = res.calls.find((c) => c.argv[0]?.endsWith('edit-plan.mjs'));
  assert.match(edit.body, /^Branch: worktree-1000-approval$/m);
});

test('park writes the plans-source base blob before handing its sha to edit-plan', async (t) => {
  const repo = makeRepo({ record: false });
  t.after(repo.cleanup);
  repo.g('checkout', '-q', 'master');
  const config = json(repo, 'coord.config.json');
  config.planStore = {
    ...config.planStore,
    authority: 'coord/plans',
    plansRoot: 'docs/superpowers/plans',
  };
  writeJson(repo, 'coord.config.json', config);
  commit(repo, 'coord.config.json');
  repo.g('push', '-q', 'origin', 'master');
  importPlanStore(repo.dir, {
    ready: true,
    codeLandSha: repo.g('rev-parse', 'master').trim(),
  });
  const planPath = readPlanSnapshot(repo.dir).readPlan('1000').path;
  planStoreWrite(repo.dir, {
    message: 'drift the authoritative plan text',
    tool: 'fixture',
    refresh: false,
    mutate: (reader) => ({ [planPath]: `${reader.read(planPath)}\nStore-only edit.\n` }),
  });
  repo.g('checkout', '-q', BRANCH);
  const snapshot = readPlanSnapshot(repo.dir);
  assert.equal(snapshot.source, 'plans');
  const base = spawnSync('git', ['-C', repo.dir, 'hash-object', '--stdin'], {
    input: snapshot.readPlan('1000').text,
    encoding: 'utf8',
  });
  assert.equal(base.status, 0, base.stderr);
  const absent = spawnSync('git', ['-C', repo.dir, 'cat-file', '-e', base.stdout.trim()], {
    encoding: 'utf8',
  });
  assert.notEqual(absent.status, 0, 'store-only text must not already exist as a raw blob');
  const res = await invoke(repo, ['park', '1000', '--gate', 'probe']);
  assert.equal(res.code, 0, res.output);
  const edit = res.calls.find((c) => c.argv[0]?.endsWith('edit-plan.mjs'));
  assert.equal(edit.argv.at(-1), base.stdout.trim());
  const readable = spawnSync('git', ['-C', repo.dir, 'cat-file', '-e', edit.argv.at(-1)], {
    encoding: 'utf8',
  });
  assert.equal(readable.status, 0, readable.stderr);
});

test('failed park publish and edit never move or release; uncommitted artifacts cannot park', async (t) => {
  const repo = makeRepo({ record: false });
  t.after(repo.cleanup);
  for (const option of [{ rejectPush: true }, { rejectEdit: true }]) {
    const res = await invoke(repo, ['park', '1000', '--gate', 'probe'], option);
    assert.equal(res.code, 1);
    assert.ok(
      !res.calls.some(
        (c) => c.argv[0]?.endsWith('move-plan.mjs') || c.argv[0]?.endsWith('release-claim.mjs'),
      ),
    );
  }
  writeFileSync(join(repo.dir, `${FIXTURE}/dossier.html`), 'dirty');
  const dirty = await invoke(repo, ['park', '1000', '--gate', 'probe']);
  assert.equal(dirty.code, 1);
  assert.match(dirty.output, /UNCOMMITTED_ARTIFACT/);
});

test('committed fixture runs through the public shim from a plain checkout, without network or model calls', (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  repo.g('checkout', '-q', 'master');
  // The public config path is the actual project registry, including its fixed stub kind.
  const config = json(repo, 'coord.config.json');
  config.approvalGates.kindsModule = 'scripts/project/approval-gate-kinds.mjs';
  writeJson(repo, 'coord.config.json', config);
  const res = runTool(
    repo.dir,
    ['apply', FIXTURE_PLAN, '--gate', 'probe'],
    join(repo.dir, 'scripts/approval-gate.mjs'),
  );
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /APPLIED: 2; held: 0/);
  assert.deepEqual(
    json(repo, '.scratch/approval-gate-fixture-result.json').map((i) => i.id),
    ['alpha', 'beta'],
  );
});

test('canonical payload fingerprints do not depend on JSON object key order', () => {
  assert.equal(
    payloadSha256({ b: [2, { d: 4, c: 3 }], a: 1 }),
    payloadSha256({ a: 1, b: [2, { c: 3, d: 4 }] }),
  );
});

test('CLI derives the only gate for apply, but names every gate when ambiguous', async (t) => {
  const single = makeRepo();
  const multiple = makeRepo({ ids: ['first', 'second'] });
  t.after(single.cleanup);
  t.after(multiple.cleanup);
  const applied = await invoke(single, ['apply', '1000']);
  assert.equal(applied.code, 0, applied.output);
  const ambiguous = await invoke(multiple, ['apply', '1000']);
  assert.equal(ambiguous.code, 1);
  assert.match(ambiguous.output, /--gate.*first, second/);
  assertNoApply(multiple);
});

test('CLI requires a record decision source and refuses conflicting sources before git', async (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  for (const flags of [[], ['--approve-recommended', '--decisions', 'file.json']]) {
    const result = await invoke(repo, ['record', '1000', ...flags]);
    assert.equal(result.code, 1);
    assert.equal(result.calls.length, 0);
    assert.match(result.output, flags.length ? /exclusive/ : /exactly one decision source/);
  }
});

// Plan 6171 D4: a consumed record does not expire; an unconsumed one still does.
test('an applied receipt reads applied past the kind expiry; an unapplied old record stays expired', async (t) => {
  for (const applied of [true, false]) {
    const repo = makeRepo();
    t.after(repo.cleanup);
    // A home-visit-class-shaped kind: seven days, applied on day 6, read on day 8.
    patchKind(repo, 'fixtureKind.expiryDays = 7;');
    const r = json(repo, RECORD);
    r.recordedAt = new Date(NOW - 8 * 86400000).toISOString();
    writeJson(repo, RECORD, r);
    commit(repo, RECORD);
    if (applied) {
      writeJson(repo, RECEIPT, {
        schema: 'approval-apply-v1',
        recordSha256: sha256(readFileSync(join(repo.dir, RECORD))),
        appliedAt: new Date(NOW - 2 * 86400000).toISOString(),
        applied: ['alpha', 'beta'],
        held: [],
      });
      commit(repo, RECEIPT);
    }
    const status = await invoke(repo, ['status', '1000']);
    assert.equal(status.code, 0, status.output);
    assert.equal(
      status.output,
      applied
        ? `probe: applied; branch: ${BRANCH}`
        : `probe: stale (RECORD_EXPIRED); branch: ${BRANCH}`,
    );
  }
});

// Plan 6171 D3: a kind that carries held items over still counts as applied.
test('heldItemsCarryOver: a partial release reads applied and names the carried ids; none released stays stale', async (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  patchKind(repo, 'fixtureKind.heldItemsCarryOver = true;');
  const state = json(repo, `${FIXTURE}/state.json`);
  state.beta.version = 2;
  writeJson(repo, `${FIXTURE}/state.json`, state);
  const res = await invoke(repo, ['apply', '1000', '--gate', 'probe']);
  assert.equal(res.code, 0, res.output);
  assert.match(res.output, /HELD_FINGERPRINT_CHANGED: Example Beta/);
  assert.deepEqual(json(repo, RECEIPT).held, ['beta']);
  commit(repo, RECEIPT, `${FIXTURE}/state.json`);
  const status = await invoke(repo, ['status', '1000']);
  assert.equal(
    status.output,
    `probe: applied; held: beta (carried to the next proposal); branch: ${BRANCH}`,
  );

  const none = makeRepo();
  t.after(none.cleanup);
  patchKind(none, 'fixtureKind.heldItemsCarryOver = true;');
  const all = json(none, `${FIXTURE}/state.json`);
  all.alpha.version = 2;
  all.beta.version = 2;
  writeJson(none, `${FIXTURE}/state.json`, all);
  const held = await invoke(none, ['apply', '1000', '--gate', 'probe']);
  assert.equal(held.code, 1);
  assert.match(held.output, /ALL_ITEMS_HELD/);
  commit(none, RECEIPT, `${FIXTURE}/state.json`);
  assert.match((await invoke(none, ['status', '1000'])).output, /probe: stale \(ITEMS_HELD\)/);
});

// Plan 6171 D6: a kind may exempt a small proposal from the sitting.
test('approvalExempt: status reads exempt, apply releases every item without a record, then applied', async (t) => {
  const repo = makeRepo({ record: false });
  t.after(repo.cleanup);
  patchKind(
    repo,
    "fixtureKind.approvalExempt = (ctx) => (ctx.items.length <= 3 ? 'AT_OR_BELOW_3' : null);",
  );
  commit(repo, `${FIXTURE}/kinds.mjs`);
  const status = await invoke(repo, ['status', '1000']);
  assert.equal(status.output, `probe: exempt (AT_OR_BELOW_3); branch: ${BRANCH}`);
  const applied = await invoke(repo, ['apply', '1000', '--gate', 'probe']);
  assert.equal(applied.code, 0, applied.output);
  assert.match(applied.output, /APPLIED: 3; held: 0/);
  assert.deepEqual(
    json(repo, '.scratch/approval-gate-fixture-result.json').map((i) => i.id),
    ['alpha', 'beta', 'gamma'],
  );
  const receipt = json(repo, RECEIPT);
  assert.equal(receipt.exempt, 'AT_OR_BELOW_3');
  assert.equal(
    receipt.proposalSha256,
    sha256(readFileSync(join(repo.dir, `${FIXTURE}/proposal.json`))),
  );
  assert.equal(existsSync(join(repo.dir, RECORD)), false);
  commit(repo, RECEIPT);
  assert.equal(
    (await invoke(repo, ['status', '1000'])).output,
    `probe: applied (exempt: AT_OR_BELOW_3); branch: ${BRANCH}`,
  );
  // A changed proposal is no longer covered by the exempt receipt.
  const proposal = json(repo, `${FIXTURE}/proposal.json`);
  proposal.items[0].payload.value++;
  writeJson(repo, `${FIXTURE}/proposal.json`, proposal);
  commit(repo, `${FIXTURE}/proposal.json`);
  assert.equal(
    (await invoke(repo, ['status', '1000'])).output,
    `probe: exempt (AT_OR_BELOW_3); branch: ${BRANCH}`,
  );

  const big = makeRepo({ record: false });
  t.after(big.cleanup);
  patchKind(big, "fixtureKind.approvalExempt = (ctx) => (ctx.items.length <= 2 ? 'SMALL' : null);");
  commit(big, `${FIXTURE}/kinds.mjs`);
  assert.equal(
    (await invoke(big, ['status', '1000'])).output,
    `probe: awaiting-approval; branch: ${BRANCH}`,
  );
  const refused = await invoke(big, ['apply', '1000', '--gate', 'probe']);
  assert.match(refused.output, /NO_RECORD/);
  assertNoApply(big);
});

// Plan 6171 D5: a heartbeat plan keeps last cycle's adoptBranch and handoff after its land.
test('a recurring plan resolves this cycle branch over a stale adoptBranch and handoff', async (t) => {
  const NEW = 'worktree-1000-approval-cycle-2';
  const OLD = 'worktree-1000-approval-cycle-1';
  const planBody = `${body().replace(`adoptBranch: ${BRANCH}`, `adoptBranch: ${OLD}`)}\n## Approval gate probe\n\nBranch: ${OLD}\n`;
  const repo = makeRepo({ branch: NEW, planBody });
  t.after(repo.cleanup);
  const status = await invoke(repo, ['status', '1000']);
  assert.equal(status.code, 0, status.output);
  assert.equal(status.output, `probe: approved; branch: ${NEW}`);
  // From MAIN, a named branch missing on origin is named, never a bare rev-parse failure.
  repo.g('checkout', '-q', 'master');
  const fromMain = await invoke(repo, ['status', '1000']);
  assert.equal(fromMain.code, 1);
  assert.match(fromMain.output, new RegExp(`STALE_GATE_BRANCH: ${OLD}`));
  // Once this cycle parks, MAIN skips the stale adoptBranch and reads the parked branch.
  const parkedBody = `${planBody.replace(`Branch: ${OLD}`, `Branch: ${NEW}`)}`;
  const parked = makeRepo({ branch: NEW, planBody: parkedBody });
  t.after(parked.cleanup);
  parked.g('checkout', '-q', 'master');
  const resolved = await invoke(parked, ['status', '1000']);
  assert.equal(resolved.code, 0, resolved.output);
  assert.equal(resolved.output, `probe: approved; branch: ${NEW}`);
});

// Plan 6171 D1: a kind may refuse a release whatever the record says, and status names it.
test('releaseRefusal: status names the refusal and apply refuses before any applier', async (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  patchKind(
    repo,
    "fixtureKind.releaseRefusal = () => 'OVER_SPEND_CEILING: about $150 is over $100';",
  );
  commit(repo, `${FIXTURE}/kinds.mjs`);
  const status = await invoke(repo, ['status', '1000']);
  assert.equal(
    status.output,
    `probe: approved; refused: OVER_SPEND_CEILING: about $150 is over $100; branch: ${BRANCH}`,
  );
  const applied = await invoke(repo, ['apply', '1000', '--gate', 'probe']);
  assert.equal(applied.code, 1);
  assert.match(applied.output, /OVER_SPEND_CEILING: about \$150 is over \$100/);
  assert.ok(!applied.calls.some((call) => call.argv[0]?.endsWith('applier.mjs')));
  assertNoApply(repo);
  assert.equal(existsSync(join(repo.dir, RECEIPT)), false);
});

// Review round 1 (plan 6171): an exempt release with nothing applied must still settle.
test('approvalExempt: an empty proposal reads applied after apply; an all-held release reads stale with the held ids', async (t) => {
  const empty = makeRepo({ record: false });
  t.after(empty.cleanup);
  patchKind(empty, "fixtureKind.approvalExempt = () => 'SMALL';");
  const proposal = json(empty, `${FIXTURE}/proposal.json`);
  proposal.items = [];
  writeJson(empty, `${FIXTURE}/proposal.json`, proposal);
  commit(empty, `${FIXTURE}/kinds.mjs`, `${FIXTURE}/proposal.json`);
  const applied = await invoke(empty, ['apply', '1000', '--gate', 'probe']);
  assert.equal(applied.code, 0, applied.output);
  commit(empty, RECEIPT);
  assert.equal(
    (await invoke(empty, ['status', '1000'])).output,
    `probe: applied (exempt: SMALL); branch: ${BRANCH}`,
  );

  const held = makeRepo({ record: false });
  t.after(held.cleanup);
  patchKind(held, "fixtureKind.approvalExempt = () => 'SMALL';");
  commit(held, `${FIXTURE}/kinds.mjs`);
  const state = json(held, `${FIXTURE}/state.json`);
  for (const id of ['alpha', 'beta', 'gamma']) state[id].version = 2;
  writeJson(held, `${FIXTURE}/state.json`, state);
  const none = await invoke(held, ['apply', '1000', '--gate', 'probe']);
  assert.equal(none.code, 1);
  assert.match(none.output, /ALL_ITEMS_HELD/);
  commit(held, RECEIPT, `${FIXTURE}/state.json`);
  assert.equal(
    (await invoke(held, ['status', '1000'])).output,
    `probe: stale (ITEMS_HELD); held: alpha, beta, gamma; branch: ${BRANCH}`,
  );
});

// Review rounds 1-2 (plan 6171): either the adoptBranch or the parked handoff may be last
// cycle's live branch. This cycle's branch descends from last cycle's merged tip, so it wins.
test('from MAIN, the live branch that descends from the other named ones wins, in either order', async (t) => {
  const NEW = 'worktree-1000-approval-cycle-2';
  const OLD = 'worktree-1000-approval-cycle-1';
  for (const [adopt, parked] of [
    [OLD, NEW],
    [NEW, OLD],
  ]) {
    const planBody = `${body().replace(`adoptBranch: ${BRANCH}`, `adoptBranch: ${adopt}`)}\n## Approval gate probe\n\nBranch: ${parked}\n`;
    const repo = makeRepo({ branch: NEW, planBody });
    t.after(repo.cleanup);
    repo.g('push', '-q', 'origin', `master:refs/heads/${OLD}`);
    repo.g('fetch', '-q', 'origin');
    repo.g('checkout', '-q', 'master');
    const status = await invoke(repo, ['status', '1000']);
    assert.equal(status.code, 0, status.output);
    assert.equal(status.output, `probe: approved; branch: ${NEW}`, `adopt ${adopt}`);
  }
});

test('a branch deleted on origin is skipped even while its local tracking ref remains', async (t) => {
  const NEW = 'worktree-1000-approval-cycle-2';
  const GONE = 'worktree-1000-approval-gone';
  // The stale branch is the parked one, which the old order read first.
  const planBody = `${body().replace(`adoptBranch: ${BRANCH}`, `adoptBranch: ${NEW}`)}\n## Approval gate probe\n\nBranch: ${GONE}\n`;
  const repo = makeRepo({ branch: NEW, planBody });
  t.after(repo.cleanup);
  // An unrelated line of history, so lineage cannot decide; only liveness can.
  repo.g('checkout', '-q', '--orphan', GONE);
  repo.g('commit', '-q', '--allow-empty', '-m', 'unrelated');
  repo.g('push', '-q', 'origin', GONE);
  const goneTip = repo.g('rev-parse', 'HEAD').trim();
  repo.g('push', '-q', 'origin', `:refs/heads/${GONE}`);
  // A delete push drops the local tracking ref too; another checkout would still hold it.
  repo.g('update-ref', `refs/remotes/origin/${GONE}`, goneTip);
  assert.ok(repo.g('rev-parse', `refs/remotes/origin/${GONE}`).trim());
  repo.g('checkout', '-q', '-f', 'master');
  const status = await invoke(repo, ['status', '1000']);
  assert.equal(status.code, 0, status.output);
  assert.equal(status.output, `probe: approved; branch: ${NEW}`);
});

// Review round 3 (plan 6171): branch choice edge cases.
test('two live named branches with no lineage order stop as AMBIGUOUS_BRANCH, whatever adoptBranch says', async (t) => {
  const NEW = 'worktree-1000-approval-cycle-2';
  const OTHER = 'worktree-1000-approval-other';
  const planBody = `${body().replace(`adoptBranch: ${BRANCH}`, `adoptBranch: ${OTHER}`)}\n## Approval gate probe\n\nBranch: ${NEW}\n`;
  const repo = makeRepo({ branch: NEW, planBody });
  t.after(repo.cleanup);
  repo.g('checkout', '-q', '--orphan', OTHER);
  repo.g('commit', '-q', '--allow-empty', '-m', 'unrelated');
  repo.g('push', '-q', 'origin', OTHER);
  repo.g('checkout', '-q', '-f', 'master');
  const status = await invoke(repo, ['status', '1000']);
  assert.equal(status.code, 1);
  assert.match(
    status.output,
    /AMBIGUOUS_BRANCH: .*worktree-1000-approval-other.*worktree-1000-approval-cycle-2/,
  );
});

test('status fetches a named branch that is live on origin but was never fetched here', async (t) => {
  const NEW = 'worktree-1000-approval-cycle-2';
  const planBody = `${body().replace(`adoptBranch: ${BRANCH}`, `adoptBranch: ${NEW}`)}`;
  const repo = makeRepo({ branch: NEW, planBody });
  t.after(repo.cleanup);
  repo.g('checkout', '-q', 'master');
  repo.g('update-ref', '-d', `refs/remotes/origin/${NEW}`);
  const status = await invoke(repo, ['status', '1000']);
  assert.equal(status.code, 0, status.output);
  assert.equal(status.output, `probe: approved; branch: ${NEW}`);
});

test("a cloud drain's claude/drain-<id> checkout is the plan's own branch", async (t) => {
  const DRAIN = 'claude/drain-1000-approval-cycle-2';
  const OLD = 'worktree-1000-approval-cycle-1';
  const planBody = `${body().replace(`adoptBranch: ${BRANCH}`, `adoptBranch: ${OLD}`)}`;
  const repo = makeRepo({ branch: DRAIN, planBody });
  t.after(repo.cleanup);
  repo.g('push', '-q', 'origin', `master:refs/heads/${OLD}`);
  const status = await invoke(repo, ['status', '1000']);
  assert.equal(status.code, 0, status.output);
  assert.equal(status.output, `probe: approved; branch: ${DRAIN}`);
});

test('runtime command (plan 8286): a 40 MB answer passes', () => {
  const size = 40 * 1024 * 1024;
  const { command } = runtime(dirname(fileURLToPath(import.meta.url)), spawnSync);
  const big = `process.stdout.write('x'.repeat(${size}))`;
  assert.equal(command(process.execPath, ['-e', big]).length, size);
});
