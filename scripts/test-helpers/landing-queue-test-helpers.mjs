import { scrubGitRepoSelectors } from '../coord/child-env.mjs';
scrubGitRepoSelectors();
// Shared disposable-repository fixtures for landing-queue tests (plan 4603).
// scripts/landing-queue.test.mjs (plan 504)
// Integration: the landing-queue CLI against a real bare origin + two clones
// (two parallel sessions). Proves the done-criteria queue semantics:
//   - FIFO ordering survives a moving master (push order = queue order, zero leapfrog)
//   - dequeue promotes the next waiter; enqueue is idempotent (position retained)
//   - a fresh head refuses a steal; a stale head is stolen WITH an audit line
//   - every queue-doc commit carries the Coord-Write trailer (lint-guard food)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
// plan 3459: the pinned-snapshot seam. `groundTruthSource`/`pruneAllLanded` are exported for
// exactly one reason — the pinning property (an answer that is a function of the SHA alone)
// can only be asserted by building two sources at two known commits over one unchanged tree.
import { parseQueueArgs, groundTruthSource, pruneAllLanded } from '../coord/landing-queue.mjs';
import {
  acquire,
  acquireAll,
  readLease,
  releaseExpected,
  appendClaimEvent,
  setClaimState,
  claimState,
} from '../coord/ref-lease.mjs';
import { buildClaimMessage } from '../coord/claim-plan-lib.mjs';
// plan 2603: HEARTBEAT_REF_PREFIX is the only extra thing these integration tests need
// from the new module — everything else is exercised through the CLI (`lq`) exactly like
// every other verb in this file.
import { HEARTBEAT_REF_PREFIX } from '../coord/queue-heartbeat-ref.mjs';
// plan 3973: the queue doc lives on the coord ref; these tests read it back the way the accessor
// does (fetch by explicit refspec, show the doc at the tracking ref's tip) and write a RAW doc
// the way an older CLI or a hand edit would (a child commit pushed onto the ref).
import {
  QUEUE_REF,
  QUEUE_REF_LOCAL,
  QUEUE_FETCH_REFSPEC,
  QUEUE_DOC_NAME,
} from '../coord/landing-queue-ref.mjs';
// plan 3000: the operator-override's PURE surface (the reason normalizer and the two
// now-disjoint audit counters) is asserted directly — the rest of the override rides the
// CLI like every other verb here.
import {
  normalizeOverrideReason,
  OVERRIDE_REASON_MAX,
  parseAuditLine,
  demoteAuditCount,
  operatorDemoteAuditCount,
  applyDemote,
  OPERATOR_AXIS,
  deadLandVerdict,
  IN_LAND_STATE,
  DEFAULT_DEMOTE_STALE_MIN,
} from '../coord/landing-queue-lib.mjs';
// plan 3000 review fix: the land-duration reader is the OTHER production consumer of the
// audit grammar, so its knowledge of the new verb is pinned here beside the writer's.
import { parseQueueAudit } from '../coord/land-duration-lib.mjs';
// plan 3459 (review): the board/queue paths are CONFIG, never hard-coded in a fixture.
import { loadCoordConfig } from '../coord/coord-config.mjs';

const HERE = join(dirname(fileURLToPath(import.meta.url)), '..');

const CLI = join(HERE, 'landing-queue.mjs');

for (const k of [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
])
  delete process.env[k];

function makeOriginAndClones() {
  const root = mkdtempSync(join(tmpdir(), 'landing-queue-test-'));
  const origin = join(root, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'master', origin]);
  const clone = (name) => {
    const dir = join(root, name);
    execFileSync('git', ['clone', '-q', origin, dir]);
    execFileSync('git', ['-C', dir, 'config', 'user.email', `${name}@t.t`]);
    execFileSync('git', ['-C', dir, 'config', 'user.name', name]);
    return dir;
  };
  const A = clone('A');
  writeFileSync(join(A, 'base.txt'), 'base\n');
  // plan 989: ignore .claude/ (where the pre-5400 coord checkout lived) so `git add -A` here never
  // sweeps tool state — mirrors the real repo's .gitignore.
  writeFileSync(join(A, '.gitignore'), '.claude/\n');
  execFileSync('git', ['-C', A, 'add', '-A']);
  execFileSync('git', ['-C', A, 'commit', '-qm', 'init']);
  execFileSync('git', ['-C', A, 'push', '-q', 'origin', 'master']);
  const B = clone('B');
  return { root, origin, A, B, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function queueDocOnOrigin(cloneDir) {
  execFileSync('git', ['-C', cloneDir, 'fetch', '-q', 'origin', QUEUE_FETCH_REFSPEC]);
  return execFileSync('git', ['-C', cloneDir, 'show', `${QUEUE_REF_LOCAL}:${QUEUE_DOC_NAME}`], {
    encoding: 'utf8',
  });
}

function writeRawQueueDocOnOrigin(cloneDir, text, message = 'raw queue doc') {
  const g = (args, opts = {}) =>
    execFileSync('git', ['-C', cloneDir, ...args], { encoding: 'utf8', ...opts }).trim();
  g(['fetch', '-q', 'origin', QUEUE_FETCH_REFSPEC]);
  const parent = g(['rev-parse', '--verify', QUEUE_REF_LOCAL]);
  const blob = g(['hash-object', '-w', '--stdin'], { input: text });
  const tree = g(['mktree'], { input: `100644 blob ${blob}\t${QUEUE_DOC_NAME}\n` });
  const commit = g(['commit-tree', tree, '-p', parent, '-m', message]);
  g(['push', '-q', 'origin', `${commit}:${QUEUE_REF}`]);
  g(['update-ref', QUEUE_REF_LOCAL, commit]);
  return commit;
}

function lq(cwd, args, env = {}) {
  return execFileSync('node', [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

const lqJson = (cwd, args, env) => JSON.parse(lq(cwd, [...args, '--json'], env));

function archivePlan(cloneDir, slug) {
  // plan 989: a coord op (lq enqueue) publishes straight to origin (coordWrite), so cloneDir's
  // own local master falls behind origin — re-sync before this DIRECT push or it is non-ff.
  execFileSync('git', ['-C', cloneDir, 'pull', '-q', '--rebase', 'origin', 'master']);
  const dir = join(cloneDir, 'docs', 'superpowers', 'plans', 'archive');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${slug}.md`), `# ${slug}\n`);
  execFileSync('git', ['-C', cloneDir, 'add', '-A']);
  execFileSync('git', ['-C', cloneDir, 'commit', '-qm', `archive ${slug}`]);
  execFileSync('git', ['-C', cloneDir, 'push', '-q', 'origin', 'master']);
}

// plan 5741 task 4: a batch's ground truth is its member CLAIMS — each records batch=<slug> in
// its claim commit (claim-plan.mjs batch). claimBatch pushes those claims to origin; releaseBatch
// releases them, the way a land's post-merge release does.
const BATCH_MEMBERS = ['9001', '9002'];
function claimBatch(cloneDir, slug, members = BATCH_MEMBERS) {
  const r = acquireAll(cloneDir, {
    claims: members.map((planId) => ({
      planId,
      message: buildClaimMessage({
        planId,
        sessionUuid: 'S-batch',
        host: 'PC-A',
        iso: '2026-11-07T00:00:00Z',
        fields: { batch: slug },
      }),
    })),
  });
  if (!r.won) throw new Error(`claimBatch: could not claim ${slug}`);
}

function releaseBatch(cloneDir, slug, members = BATCH_MEMBERS) {
  for (const planId of members) {
    const lease = readLease(cloneDir, planId);
    if (lease?.held)
      releaseExpected(cloneDir, { planId, expectedSha: lease.sha, reason: `${slug} landed` });
  }
}

// plan 5741 task 4: a single plan's claim, through the real claim path (ref-lease acquire), put in
// `state` with a real `state` event (ref-lease setClaimState) — the way a land marks its head
// LANDING. The queue reads a single-plan head's LANDING from the claim its slug's leading id names,
// so a test that needs a mid-land head claims that id here. Returns the claim sha.
function claimPlanWithState(cloneDir, planId, state = 'ACTIVE') {
  const r = acquire(cloneDir, {
    planId,
    message: buildClaimMessage({
      planId,
      sessionUuid: 'S-head',
      host: 'PC-A',
      iso: '2026-11-07T00:00:00Z',
    }),
  });
  if (!r.won) throw new Error(`claimPlanWithState: could not claim plan ${planId}`);
  if (state !== 'ACTIVE') setPlanClaimState(cloneDir, planId, state, r.sha);
  return r.sha;
}

// Move an already-held claim to `state` (a real `state` event on the claim `expectSha` names).
function setPlanClaimState(cloneDir, planId, state, expectSha = null) {
  const ev = setClaimState(cloneDir, { planId, state, expectSha });
  if (!ev.appended) throw new Error(`setPlanClaimState: plan ${planId} → ${state}: ${ev.reason}`);
  return ev;
}

// The claim's session state as the queue reads it: null when not held, else ACTIVE/PAUSED/LANDING.
const planClaimState = (cloneDir, planId) => claimState(readLease(cloneDir, planId));

// Make the claim-namespace read fail for any clone that has not fetched the member claims
// since: `writer` appends a fresh event to a member claim, and that event's object is then deleted
// from ORIGIN, so a later claim fetch reports missing objects. Only the claim refs point at the
// lost object, so the master and queue fetches still succeed and the claim axis is isolated.
function breakClaimNamespaceRead(s, { writer = s.A, planId = BATCH_MEMBERS[0] } = {}) {
  const lease = readLease(writer, planId);
  if (!lease?.held) throw new Error(`breakClaimNamespaceRead: plan ${planId} holds no claim`);
  const ev = appendClaimEvent(writer, {
    planId,
    claimSha: lease.sha,
    type: 'state',
    set: { state: lease.fields.state === 'PAUSED' ? 'ACTIVE' : 'PAUSED' },
  });
  if (!ev.sha) throw new Error('breakClaimNamespaceRead: no event was written');
  rmSync(join(s.origin, 'objects', ev.sha.slice(0, 2), ev.sha.slice(2)), { force: true });
  const probe = spawnSync('git', ['-C', s.origin, 'cat-file', '-e', ev.sha], { encoding: 'utf8' });
  assert.notEqual(probe.status, 0, 'fixture precondition: the event object is gone from origin');
}

function movingMaster(s, n) {
  // an unrelated sibling push between queue ops — the "moving master" the queue must survive
  execFileSync('git', ['-C', s.A, 'pull', '-q', '--rebase', 'origin', 'master']);
  writeFileSync(join(s.A, `noise-${n}.txt`), `${n}\n`);
  execFileSync('git', ['-C', s.A, 'add', '-A']);
  execFileSync('git', ['-C', s.A, 'commit', '-qm', `noise-${n}`]);
  execFileSync('git', ['-C', s.A, 'push', '-q', 'origin', 'master']);
}

const NEVER_ALLOCATED_PID = 0x7ffffffe; // 2147483646

function pidProvablyAbsent(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return e?.code === 'ESRCH';
  }
}

function deadPid() {
  if (pidProvablyAbsent(NEVER_ALLOCATED_PID)) return NEVER_ALLOCATED_PID;
  for (let attempt = 0; attempt < 25; attempt += 1) {
    const pid = spawnSync(process.execPath, ['-e', 'process.exit(0)']).pid;
    if (Number.isFinite(pid) && pid > 0 && pidProvablyAbsent(pid)) return pid;
  }
  throw new Error(
    `deadPid: pid ${NEVER_ALLOCATED_PID} did not probe as ESRCH on this platform and no ` +
      'spawned-and-exited pid stayed absent across 25 attempts — the fixture, not the queue, is broken',
  );
}

function pushBranchWithFile(cloneDir, branch, file, content = 'x\n') {
  execFileSync('git', ['-C', cloneDir, 'fetch', '-q', 'origin', 'master']);
  execFileSync('git', ['-C', cloneDir, 'checkout', '-q', '-B', branch, 'origin/master']);
  mkdirSync(dirname(join(cloneDir, file)), { recursive: true });
  writeFileSync(join(cloneDir, file), content);
  execFileSync('git', ['-C', cloneDir, 'add', '-A']);
  execFileSync('git', ['-C', cloneDir, 'commit', '-qm', `${branch}: touch ${file}`]);
  execFileSync('git', ['-C', cloneDir, 'push', '-qf', 'origin', branch]);
  execFileSync('git', ['-C', cloneDir, 'checkout', '-q', 'master']);
}

function originRefShas(origin, ref) {
  return execFileSync('git', ['ls-remote', origin, ref], { encoding: 'utf8' }).trim();
}

function originMasterSha(origin) {
  return originRefShas(origin, 'refs/heads/master');
}

const NOW = Date.UTC(2026, 7, 24, 12, 0, 0);

const minsAgo = (m) => new Date(NOW - m * 60_000).toISOString();

const deadBase = {
  headSlug: '2347-slug',
  headState: IN_LAND_STATE,
  headHost: 'WORKSTATION-TESTBOX1', // personal-data-ok: a synthetic hostname-shaped fixture, not a real machine
  thisHost: 'WORKSTATION-TESTBOX1', // personal-data-ok: a synthetic hostname-shaped fixture, not a real machine
  headHeartbeatIso: minsAgo(540), // 9 hours
  holderPidAlive: false, // the landing process is provably gone
  sidecar: null,
  nowMs: NOW,
};

function injectRawQueueRow(cloneDir, copyOf, newSlug) {
  const doc = queueDocOnOrigin(cloneDir);
  const row = doc.split('\n').find((l) => l.startsWith(`| ${copyOf} |`));
  assert.ok(row, `precondition: a row for ${copyOf} exists to copy`);
  writeRawQueueDocOnOrigin(
    cloneDir,
    doc.replace(row, `${row}\n| ${newSlug} |${row.slice(row.indexOf('|', 2))}`),
    `inject ${newSlug}`,
  );
}

function breakObjectAt(cloneDir, spec) {
  const pathAtOrigin = spec.includes(':') ? spec : `origin/master:${spec}`;
  const sha = execFileSync('git', ['-C', cloneDir, 'rev-parse', pathAtOrigin], {
    encoding: 'utf8',
  }).trim();
  rmSync(join(cloneDir, '.git', 'objects', sha.slice(0, 2), sha.slice(2)), { force: true });
  // The property the fixture actually needs, asserted directly rather than inferred from the
  // loose-file layout: the object is now UNREADABLE. If a git version or config kept a packed
  // copy, this fails here — a loud fixture failure, never a test that quietly proves nothing.
  const probe = spawnSync('git', ['-C', cloneDir, 'cat-file', '-e', sha], { encoding: 'utf8' });
  assert.notEqual(
    probe.status,
    0,
    `fixture precondition: ${pathAtOrigin}'s object ${sha} must be unreadable after deleting ` +
      `its loose file (a packed copy would leave this test asserting nothing — unpack first)`,
  );
}

const lqRaw = (cwd, args, env = {}) =>
  spawnSync('node', [CLI, ...args], { cwd, encoding: 'utf8', env: { ...process.env, ...env } });

export {
  HERE,
  CLI,
  makeOriginAndClones,
  queueDocOnOrigin,
  writeRawQueueDocOnOrigin,
  lq,
  lqJson,
  archivePlan,
  claimBatch,
  releaseBatch,
  claimPlanWithState,
  setPlanClaimState,
  planClaimState,
  breakClaimNamespaceRead,
  movingMaster,
  NEVER_ALLOCATED_PID,
  pidProvablyAbsent,
  deadPid,
  pushBranchWithFile,
  originRefShas,
  originMasterSha,
  NOW,
  minsAgo,
  deadBase,
  injectRawQueueRow,
  breakObjectAt,
  lqRaw,
};
