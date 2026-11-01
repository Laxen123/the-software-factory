// New name-paired suite for the approval-gate module; all git mutations use isolated origins.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeIsolatedRepo, runTool } from '../test-helpers/isolated-plan-repo.mjs';
import { main, parseGates, payloadSha256, sha256, validateRecord } from './approval-gate.mjs';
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
  return `---\nsummary: Approval gate test\nstage: specced\nexecModel: sol\ncloudExec: true\nloop: afk\nspecReview: abc123\nadoptBranch: ${BRANCH}\napprovalGates: [${ids.join(', ')}]\n---\n\n# Approval test\n\n## Approval gates\n\n${ids.map(gateSection).join('\n')}`;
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
function makeRepo({ ids = ['probe'], record = true } = {}) {
  const repo = makeIsolatedRepo({
    prefix: 'approval-gate',
    startFolder: 'waiting-operator',
    basename: '1000-Other-approval.md',
    body: body(ids),
    coordConfig: {
      approvalGates: { kindsModule: `${FIXTURE}/kinds.mjs`, recordsDir: `${FIXTURE}/records` },
    },
  });
  cpSync(source, join(repo.dir, FIXTURE), { recursive: true });
  commit(repo, FIXTURE);
  repo.g('push', '-q', 'origin', 'master');
  repo.g('checkout', '-qb', BRANCH);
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
  repo.g('push', '-qu', 'origin', BRANCH);
  return repo;
}
async function invoke(
  repo,
  args,
  { held = false, rejectPush = false, rejectEdit = false, rejectFetch = false } = {},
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
  const repo = makeRepo();
  t.after(repo.cleanup);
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
  const repo = makeRepo({ record: false });
  t.after(repo.cleanup);
  const tip = repo.g('rev-parse', BRANCH).trim();
  repo.g('checkout', '-q', 'master');
  // First parks have no adoptBranch yet: move-plan stamps it only on the later
  // ready/ promotion. The committed park handoff locates the execution branch.
  const parkedBody =
    readFileSync(join(repo.dir, repo.srcRel), 'utf8').replace(/^adoptBranch:.*\n/m, '') +
    `\n## Approval gate probe\n\nBranch: ${BRANCH}\n`;
  writeFileSync(join(repo.dir, repo.srcRel), parkedBody);
  commit(repo, repo.srcRel);
  repo.g('push', '-q', 'origin', 'master');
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
  assert.ok(res.calls.at(-1).argv[0].endsWith('move-plan.mjs'));
  assert.deepEqual(res.calls.at(-1).argv.slice(1), ['1000', 'ready']);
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
  const repo = makeRepo({ record: false });
  t.after(repo.cleanup);
  repo.g('checkout', '-q', 'master');
  const before = repo.g('rev-parse', 'HEAD');
  const res = await invoke(repo, ['record', '1000', '--gate', 'probe', '--approve-recommended'], {
    rejectPush: true,
  });
  assert.equal(res.code, 1);
  assert.match(res.output, /push refused/);
  assert.equal(repo.g('rev-parse', 'HEAD'), before);
  assert.ok(!res.calls.some((c) => c.argv[0]?.endsWith('move-plan.mjs')));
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
  const repo = makeRepo({ record: false });
  t.after(repo.cleanup);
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
  const repo = makeRepo({ ids: ['first', 'second'], record: false });
  t.after(repo.cleanup);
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
  assert.ok(
    events[2].argv.includes(
      '[axis: data-ruling] Review approval gate probe on worktree-1000-approval; record the decisions.',
    ),
  );
  assert.deepEqual(events[2].argv.slice(-2), ['--unblock', 'decision']);
  assert.deepEqual(events[3].argv.slice(1), ['release', '1000']);
});

function cutoverRepo(t, { cutAfter = false } = {}) {
  const repo = makeRepo({ record: false });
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
