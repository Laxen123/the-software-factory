#!/usr/bin/env node
// A git-backed approval protocol. Project policy enters only through the configured registry.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { blockedByText } from './blocked-by-lib.mjs';
import { GIT_MAXBUFFER } from './child-env.mjs';
import { movePlanInProcess } from './move-plan.mjs';
import { repoRootFrom } from './scripts-anchor.mjs';
import { readFrontmatterScalar } from './build-index-lib.mjs';
import { approvalGateParkLine, approvalGateSections } from './plan-record.mjs';
import { parseFlags } from './parse-flags.mjs';
import { writeWhySection } from './plan-body-state.mjs';
import { isCloudSession } from './session-env.mjs';
import { readPlanSnapshot, readPlanSnapshotForWrite, resolvePlanBase } from './plan-store-ref.mjs';

export const RECORD_SCHEMA = 'approval-record-v1';
const DEFAULT_EXPIRY_DAYS = 14;
const HASH = /^[a-f0-9]{64}$/;
const TOKEN = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const fail = (reason, detail) => {
  throw new Error(`${reason}: ${detail}`);
};
export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
export function payloadSha256(value) {
  const canonical = (v) =>
    Array.isArray(v)
      ? v.map(canonical)
      : v && typeof v === 'object'
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, canonical(v[k])]),
          )
        : v;
  return sha256(JSON.stringify(canonical(value)));
}

export function repoPath(root, path) {
  if (
    typeof path !== 'string' ||
    !path ||
    isAbsolute(path) ||
    path.includes('\\') ||
    path.includes(':') ||
    path.split('/').some((p) => !p || p === '.' || p === '..')
  )
    fail('INVALID_PATH', String(path));
  const full = resolve(root, path);
  if (relative(root, full).startsWith('..')) fail('INVALID_PATH', path);
  return full;
}

// Gate metadata is deliberately small: ordered frontmatter ids and a section with
// ### <id>, followed by plain kind:, proposal:, dossier: fields.
export function parseGates(body) {
  // Preserve case so invalid ids cannot be silently normalized by the board reader.
  const stamp = readFrontmatterScalar(body, 'approvalGates');
  if (!stamp || !/^\[\s*[a-z0-9_-]+(?:\s*,\s*[a-z0-9_-]+)*\s*\]$/i.test(stamp))
    fail('INVALID_GATES', 'use frontmatter flow list approvalGates: [a, b] with unique ids');
  const ids = stamp
    .slice(1, -1)
    .split(',')
    .map((id) => id.trim());
  const assertLowercaseId = (id) => {
    if (id !== id.toLowerCase()) fail('INVALID_GATE_ID', `${id}: gate ids must be lowercase`);
  };
  ids.forEach(assertLowercaseId);
  if (ids.some((id) => !TOKEN.test(id)) || new Set(ids).size !== ids.length)
    fail('INVALID_GATES', 'use frontmatter flow list approvalGates: [a, b] with unique ids');
  const sections = [
    ...body
      .replace(/\r/g, '')
      .matchAll(/^## Approval gates[ \t]*\n([\s\S]*?)(?=^## |$(?![\s\S]))/gm),
  ];
  if (sections.length !== 1) fail('INVALID_GATES', 'need one ## Approval gates section');
  const section = sections[0][1];
  const headings = [...section.matchAll(/^### ([^\n]+)\n/gm)].map((m) => m[1].trim());
  headings.forEach(assertLowercaseId);
  if (
    headings.length !== ids.length ||
    ids.some((id) => headings.filter((h) => h === id).length !== 1)
  )
    fail('INVALID_GATES', 'need one ### <gate-id> subsection per declared gate');
  return ids.map((id) => {
    const heading = new RegExp(`^### ${id}[ \\t]*\\n([\\s\\S]*?)(?=^### |$(?![\\s\\S]))`, 'm');
    const text = section.match(heading)?.[1] ?? '';
    const gate = { id };
    for (const field of ['kind', 'proposal', 'dossier']) {
      const values = [...text.matchAll(new RegExp(`^${field}:[ \\t]*(\\S[^\\n]*?)[ \\t]*$`, 'gm'))];
      if (values.length !== 1)
        fail('INVALID_GATE', `${id} needs one ${field}: in ## Approval gates`);
      gate[field] = values[0][1];
    }
    if (!TOKEN.test(gate.kind)) fail('INVALID_KIND', gate.kind);
    return gate;
  });
}

export function validateRecord(record, { plan, gate, items }) {
  if (
    !record ||
    record.schema !== RECORD_SCHEMA ||
    record.plan !== plan ||
    record.gate !== gate.id ||
    record.kind !== gate.kind
  )
    fail('INVALID_RECORD', 'schema, plan, gate or kind differs');
  if (
    record.proposal?.path !== gate.proposal ||
    !HASH.test(record.proposal.sha256) ||
    !/^[a-f0-9]{40,64}$/.test(record.proposal.branchSha ?? '') ||
    record.dossier?.path !== gate.dossier ||
    !HASH.test(record.dossier.sha256)
  )
    fail('INVALID_RECORD', 'proposal or dossier binding is invalid');
  if (
    !Number.isFinite(Date.parse(record.recordedAt)) ||
    typeof record.recordedBy !== 'string' ||
    !record.recordedBy.trim() ||
    !Array.isArray(record.items)
  )
    fail('INVALID_RECORD', 'recordedAt, recordedBy and items are required');
  const seen = new Set();
  for (const item of record.items) {
    if (
      !item ||
      typeof item.id !== 'string' ||
      seen.has(item.id) ||
      typeof item.name !== 'string' ||
      !item.name.trim() ||
      !['approve', 'hold', 'correct'].includes(item.decision) ||
      !HASH.test(item.payloadSha256) ||
      !HASH.test(item.seedSha256)
    )
      fail('INVALID_RECORD', `invalid or duplicate item ${item?.id}`);
    if ((item.decision === 'correct') !== (item.correction !== undefined))
      fail('INVALID_RECORD', `correction required only for correct: ${item.id}`);
    seen.add(item.id);
  }
  if (items && (items.length !== seen.size || items.some((i) => !seen.has(i.id))))
    fail('INVALID_RECORD', 'item scope differs from proposal');
  return record;
}

function defaultRun(file, args, options) {
  return spawnSync(file, args, options);
}
export function runtime(root, run) {
  function command(file, args, options = {}) {
    if (typeof file !== 'string' || !Array.isArray(args) || args.some((a) => typeof a !== 'string'))
      fail('INVALID_ARGV', 'expected file and string args');
    const result = run(file, args, {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: GIT_MAXBUFFER,
      timeout: 600000,
      ...options,
    });
    if (result.error || result.status !== 0)
      fail(
        'COMMAND_FAILED',
        `${file} ${args[0] ?? ''}: ${result.error?.message ?? result.stderr ?? result.stdout ?? result.status}`,
      );
    return String(result.stdout ?? '');
  }
  const git = (args, options) => command('git', args, options);
  function maybeBlob(ref, path) {
    repoPath(root, path);
    // Test existence independently so corruption/other git failures never masquerade as absence.
    const files = git(['ls-tree', '-r', '--name-only', ref, '--', path]).trim().split('\n');
    return files.includes(path) ? git(['show', `${ref}:${path}`]) : null;
  }
  return { root, command, git, maybeBlob };
}

function planAt(rt, ref, arg) {
  let snapshot = readPlanSnapshot(rt.root);
  if (snapshot.source !== 'plans')
    snapshot = readPlanSnapshot(rt.root, { historicalRef: ref, fetch: false });
  const plan =
    snapshot.readPlan(arg) ||
    (snapshot.source === 'legacy' && snapshot.io.read(arg) !== null ? { path: arg } : null);
  if (!plan || plan.statusFolder === 'archive') fail('PLAN_NOT_FOUND', `${arg} at ${snapshot.sha}`);
  const { text, baseSha } = resolvePlanBase(rt.root, arg, { snapshot });
  return { path: plan.path, body: text, blobSha: baseSha };
}

async function context(
  rt,
  arg,
  { refreshBranch = false, readCurrentBranch = !refreshBranch } = {},
) {
  const current = rt.git(['branch', '--show-current']).trim();
  const initialRef = current && !['master', 'main'].includes(current) ? 'HEAD' : 'origin/master';
  let plan = planAt(rt, initialRef, arg);
  const ownId = basename(plan.path).match(/^(\d+)(?:-|$)/)?.[1];
  const adopt = plan.body.match(/^adoptBranch:\s*['"]?([^\s'"\r\n]+)['"]?\s*$/m)?.[1];
  // A first park precedes the ready/ move that stamps adoptBranch. Its handoff
  // is therefore the branch locator for the very first attended sitting.
  const parkedBranches = new Set(
    approvalGateSections(plan.body)
      .map((s) => s.branch)
      .filter(Boolean),
  );
  // A recurring (heartbeat) plan keeps last cycle's adoptBranch and handoff after its land, and
  // either one can name last cycle's branch (plan 6171 D5). Candidates are this plan's own
  // checkout, the adoptBranch and the parked branches; the checkout of another branch counts
  // only when the plan names none.
  const parked = [...parkedBranches];
  const ownBranch =
    ownId &&
    current &&
    [`worktree-${ownId}`, `claude/drain-${ownId}`].some(
      (own) => current === own || current.startsWith(`${own}-`),
    );
  let candidates = [...new Set([ownBranch ? current : null, adopt, ...parked].filter(Boolean))];
  if (!candidates.length && current) candidates = [current];
  if (!candidates.length) fail('NO_ADOPT_BRANCH', 'use a plan branch or an adoptBranch plan');
  for (const name of candidates) rt.git(['check-ref-format', '--branch', name]);
  const readsHead = (name) => name === current && readCurrentBranch;
  // Liveness comes from origin itself, so a deleted branch is skipped even while a local
  // tracking ref survives. Offline, status falls back to the local refs; record and apply refuse.
  let remote = null;
  const asked = candidates.filter((name) => !readsHead(name));
  if (asked.length)
    try {
      remote = new Set(
        rt
          .git(['ls-remote', 'origin', ...asked.map((name) => `refs/heads/${name}`)])
          .split('\n')
          .map((line) => line.split('\t')[1]?.replace(/^refs\/heads\//, ''))
          .filter(Boolean),
      );
    } catch (e) {
      if (refreshBranch) fail('BRANCH_FETCH_FAILED', `${asked.join(', ')}; ${e.message}`);
    }
  const tips = new Map();
  for (const name of candidates) {
    if (!readsHead(name) && remote && !remote.has(name)) continue;
    // record and apply always refresh the tracking ref, the checkout's own branch included
    // (apply checks HEAD against it); status fetches only a live branch it has never seen.
    const unseen = () => {
      try {
        rt.git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${name}^{commit}`]);
        return false;
      } catch {
        return true;
      }
    };
    if (refreshBranch || (!readsHead(name) && remote?.has(name) && unseen()))
      try {
        rt.git(['fetch', '--quiet', 'origin', `+refs/heads/${name}:refs/remotes/origin/${name}`]);
      } catch (e) {
        fail('BRANCH_FETCH_FAILED', `${name}; ${e.message}`);
      }
    const ref = readsHead(name) ? 'HEAD' : `refs/remotes/origin/${name}`;
    try {
      tips.set(name, rt.git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).trim());
    } catch {
      // Not readable here (never fetched): not a candidate for this read.
    }
  }
  const live = candidates.filter((name) => tips.has(name));
  if (!live.length) fail('STALE_GATE_BRANCH', `${candidates.join(', ')} not on origin`);
  const descends = (from, to) => {
    try {
      rt.git(['merge-base', '--is-ancestor', tips.get(from), tips.get(to)]);
      return true;
    } catch {
      return false;
    }
  };
  // This cycle's branch was cut after last cycle's merged, so it descends from every other.
  const newest = live.find((name) => live.every((o) => o === name || descends(o, name)));
  // With no lineage order the plan's own checkout decides; anywhere else two live branches are
  // a question for whoever runs the gate, never a silent pick.
  if (!newest && !ownBranch && live.length > 1)
    fail('AMBIGUOUS_BRANCH', `${live.join(', ')} are all live and none descends from the others`);
  const branch = newest ?? live[0];
  const ref = branch === current && readCurrentBranch ? 'HEAD' : `refs/remotes/origin/${branch}`;
  const tip = rt.git(['rev-parse', `${ref}^{commit}`]).trim();
  plan = planAt(rt, tip, arg);
  const config = JSON.parse(readFileSync(join(rt.root, 'coord.config.json'), 'utf8')).approvalGates;
  if (!config?.kindsModule || !config?.recordsDir)
    fail('INVALID_CONFIG', 'approvalGates needs kindsModule and recordsDir');
  repoPath(rt.root, config.recordsDir);
  const modulePath = repoPath(rt.root, config.kindsModule);
  if (!config.kindsModule.startsWith('scripts/'))
    fail('INVALID_CONFIG', 'kindsModule must be inside scripts/');
  const { kinds } = await import(pathToFileURL(modulePath).href);
  if (!kinds || typeof kinds !== 'object') fail('INVALID_REGISTRY', 'module must export kinds');
  const planId = basename(plan.path).match(/^(\d+)(?:-|$)/)?.[1];
  if (!planId) fail('INVALID_PLAN', plan.path);
  const gates = parseGates(plan.body);
  function read(path) {
    const bytes = rt.maybeBlob(tip, path);
    if (bytes === null) fail('MISSING_BLOB', path);
    return bytes;
  }
  return {
    ...rt,
    ...plan,
    plan: planId,
    branch,
    ref,
    tip,
    gates,
    config,
    kinds,
    read,
    readJson: (path) => JSON.parse(read(path)),
    hash: payloadSha256,
  };
}

async function loadGate(ctx, gate, now) {
  const loaded = await loadGateState(ctx, gate, now);
  if (loaded.state === 'needs-proposal' || !loaded.kind.releaseRefusal) return loaded;
  // A kind may refuse a release whatever the record says (plan 6171: a week over the spend
  // ceiling); status names it and apply stops on it before any command.
  return { ...loaded, refusal: (await loaded.kind.releaseRefusal(loaded)) ?? null };
}

async function loadGateState(ctx, gate, now) {
  const kind = Object.hasOwn(ctx.kinds, gate.kind) ? ctx.kinds[gate.kind] : null;
  if (!kind) fail('UNKNOWN_KIND', gate.kind);
  const recordsDir = kind.recordsDir ?? ctx.config.recordsDir;
  repoPath(ctx.root, recordsDir);
  const recordPath = `${recordsDir}/${ctx.plan}-${gate.id}.json`;
  const receiptPath = `${recordsDir}/${ctx.plan}-${gate.id}.applied.json`;
  const proposalText = ctx.maybeBlob(ctx.tip, gate.proposal);
  const dossierText = ctx.maybeBlob(ctx.tip, gate.dossier);
  const base = { gate, kind, recordPath, receiptPath, state: 'needs-proposal' };
  if (proposalText === null || dossierText === null) return base;
  const proposal = JSON.parse(proposalText);
  const kctx = { ...ctx, gate, proposal };
  const items = await kind.items(kctx);
  if (
    !Array.isArray(items) ||
    new Set(items.map((i) => i.id)).size !== items.length ||
    items.some(
      (i) =>
        !TOKEN.test(i.id) || !i.name || !HASH.test(i.payloadSha256) || !HASH.test(i.seedSha256),
    )
  )
    fail('INVALID_ITEMS', gate.id);
  const loaded = { ...base, ...kctx, items, proposalText, dossierText, state: 'awaiting-approval' };
  const receiptText = ctx.maybeBlob(ctx.tip, receiptPath);
  let receipt = null;
  try {
    receipt = receiptText === null ? null : JSON.parse(receiptText);
  } catch {
    receipt = null;
  }
  // A kind may let a small proposal pass without a sitting (plan 6171 D6). Its receipt binds
  // the proposal bytes, since there is no record to bind.
  const exempt = kind.approvalExempt ? await kind.approvalExempt({ ...kctx, items }) : null;
  if (exempt && validExemptReceipt(receipt, proposalText, items)) {
    // Held items reopen the gate unless the kind carries them over and something was released.
    if (receipt.held.length && (!receipt.applied.length || !kind.heldItemsCarryOver))
      return { ...loaded, state: 'stale', reason: 'ITEMS_HELD', exempt, held: receipt.held };
    return { ...loaded, state: 'applied', exempt, held: receipt.held, carried: true, receipt };
  }
  const fresh = exempt ? { ...loaded, state: 'exempt', reason: exempt, exempt } : loaded;
  const recordText = ctx.maybeBlob(ctx.tip, recordPath);
  if (recordText === null) return fresh;
  try {
    // A receipt belongs to its record, whose scope may differ from a new proposal.
    const record = validateRecord(JSON.parse(recordText), { plan: ctx.plan, gate });
    const expectedIds = record.items
      .filter((i) => i.decision !== 'hold')
      .map((i) => i.id)
      .sort();
    const receiptIds = [
      ...(Array.isArray(receipt?.applied) ? receipt.applied : []),
      ...(Array.isArray(receipt?.held) ? receipt.held : []),
    ].sort();
    const validReceipt =
      receipt?.schema === 'approval-apply-v1' &&
      receipt.recordSha256 === sha256(recordText) &&
      Number.isFinite(Date.parse(receipt.appliedAt)) &&
      Array.isArray(receipt.applied) &&
      Array.isArray(receipt.held) &&
      JSON.stringify(receiptIds) === JSON.stringify(expectedIds);
    if (record.proposal.sha256 !== sha256(proposalText)) {
      // A consumed record cannot approve the replacement proposal. Drop it from
      // the loaded gate so apply also requires a fresh attended record. An exempt receipt
      // also means the old record was consumed before it.
      if (validReceipt || receipt?.exempt) return fresh;
      return {
        ...loaded,
        record,
        recordText,
        state: 'stale',
        reason: 'PROPOSAL_SHA_MISMATCH',
        held: [],
      };
    }
    validateRecord(record, { plan: ctx.plan, gate, items });
    // A record whose receipt released everything (or, for a carry-over kind, released at
    // least one item) is consumed: nothing is left to apply, so it never expires (plan 6171 D4).
    const carried = Boolean(validReceipt && kind.heldItemsCarryOver && receipt.applied.length);
    const consumed = validReceipt && (!receipt.held.length || carried);
    const expiry = kind.expiryDays ?? DEFAULT_EXPIRY_DAYS;
    if (!Number.isFinite(expiry) || expiry <= 0) fail('INVALID_EXPIRY', gate.kind);
    let reason =
      record.dossier.sha256 !== sha256(dossierText)
        ? 'DOSSIER_SHA_MISMATCH'
        : !consumed &&
            (now - Date.parse(record.recordedAt) > expiry * 86400000 ||
              Date.parse(record.recordedAt) > now)
          ? 'RECORD_EXPIRED'
          : null;
    // The record binds approved payloads as well as the top-level proposal bytes.
    for (const item of record.items) {
      const original = items.find((i) => i.id === item.id);
      const expected =
        item.decision === 'correct'
          ? await kind.correctedPayload?.({ ...kctx, item: original, correction: item.correction })
          : original.payload;
      if (expected === undefined || payloadSha256(expected) !== item.payloadSha256)
        reason ??= 'PAYLOAD_SHA_MISMATCH';
    }
    if (validReceipt && receipt.held?.length && !carried) reason ??= 'ITEMS_HELD';
    return {
      ...loaded,
      record,
      recordText,
      state: reason ? 'stale' : validReceipt ? 'applied' : 'approved',
      reason,
      held: reason === 'ITEMS_HELD' || (!reason && carried) ? receipt.held : [],
      carried: !reason && carried,
    };
  } catch (e) {
    return { ...loaded, state: 'stale', reason: `INVALID_RECORD: ${e.message}` };
  }
}

function validExemptReceipt(receipt, proposalText, items) {
  if (
    receipt?.schema !== 'approval-apply-v1' ||
    typeof receipt.exempt !== 'string' ||
    receipt.proposalSha256 !== sha256(proposalText) ||
    !Number.isFinite(Date.parse(receipt.appliedAt)) ||
    !Array.isArray(receipt.applied) ||
    !Array.isArray(receipt.held)
  )
    return false;
  const ids = [...receipt.applied, ...receipt.held].sort();
  return JSON.stringify(ids) === JSON.stringify(items.map((i) => i.id).sort());
}

function printItems(items, log) {
  for (const item of items)
    log(`${item.name} (${item.id}): ${item.decision ?? item.recommended ?? 'hold'}`);
}

function ensureOrder(gates, id) {
  const index = gates.findIndex((g) => g.gate.id === id);
  if (index < 0) fail('UNKNOWN_GATE', id);
  const blocked = gates
    .slice(0, index)
    .find((g) => !['approved', 'applied', 'exempt'].includes(g.state));
  if (blocked) fail('GATE_ORDER', `${blocked.gate.id} is ${blocked.state}; finish it before ${id}`);
  return gates[index];
}

function assertApplyCheckout(ctx) {
  const remoteTip = ctx.git(['rev-parse', `refs/remotes/origin/${ctx.branch}^{commit}`]).trim();
  try {
    ctx.git(['merge-base', '--is-ancestor', remoteTip, 'HEAD']);
  } catch (e) {
    fail(
      'APPLY_BRANCH_NOT_CONTAINED',
      `HEAD must contain origin/${ctx.branch} at ${remoteTip}; ${e.message}`,
    );
  }
}

async function applyGate(ctx, loaded, log) {
  if (loaded.state === 'applied') {
    log(`ALREADY_APPLIED: ${loaded.gate.id}`);
    return 0;
  }
  const exempt = loaded.state === 'exempt';
  if (!exempt && !loaded.record) fail('NO_RECORD', loaded.reason ?? loaded.gate.id);
  if (loaded.state === 'stale') fail(loaded.reason, loaded.gate.id);
  if (loaded.refusal) fail('RELEASE_REFUSED', `${loaded.gate.id}: ${loaded.refusal}`);
  const { kind, record } = loaded;
  // An exempt gate releases the whole proposal as proposed; there is no record to select from.
  const approved = exempt
    ? loaded.items.map((i) => ({
        id: i.id,
        name: i.name,
        decision: 'approve',
        payloadSha256: i.payloadSha256,
        seedSha256: i.seedSha256,
      }))
    : record.items.filter((i) => i.decision !== 'hold');
  const selected = [],
    held = [];
  const fingerprints = approved.length
    ? await kind.fingerprints({ ...loaded, items: approved, mode: 'working' })
    : {};
  for (const item of approved) {
    const fingerprint = fingerprints[item.id];
    if (fingerprint !== item.seedSha256) {
      held.push(item.id);
      log(`HELD_FINGERPRINT_CHANGED: ${item.name} (${item.id})`);
    } else selected.push(item);
  }
  const scratch = mkdtempSync(join(tmpdir(), 'approval-gate-apply-'));
  try {
    if (selected.length) {
      const kctx = { ...loaded, selected, scratch };
      const commands = await kind.commands(kctx);
      const invoke = (argv) => {
        if (!Array.isArray(argv) || !argv.length) fail('INVALID_ARGV', loaded.gate.kind);
        return ctx.command(argv[0], argv.slice(1));
      };
      await kind.beforeDryRun?.(kctx);
      const output = invoke(commands.dryRun);
      const actual = await kind.readDryRun({ ...kctx, output });
      if (
        !Array.isArray(actual) ||
        actual.length !== selected.length ||
        new Set(actual.map((i) => i.id)).size !== selected.length ||
        selected.some((i) => actual.find((a) => a.id === i.id)?.payloadSha256 !== i.payloadSha256)
      )
        fail('DRY_RUN_MISMATCH', 'no items applied');
      // A second fingerprint check closes changes made while the dry run was running.
      const afterDryRun = await kind.fingerprints({ ...loaded, items: selected, mode: 'working' });
      for (const item of selected)
        if (afterDryRun[item.id] !== item.seedSha256)
          fail('FINGERPRINT_CHANGED_DURING_DRY_RUN', `${item.name} (${item.id})`);
      invoke(commands.apply);
    }
    const path = repoPath(ctx.root, loaded.receiptPath);
    mkdirSync(dirname(path), { recursive: true });
    const binding = exempt
      ? { exempt: loaded.exempt, proposalSha256: sha256(loaded.proposalText) }
      : { recordSha256: sha256(loaded.recordText) };
    writeFileSync(
      path,
      `${JSON.stringify({ schema: 'approval-apply-v1', ...binding, appliedAt: new Date().toISOString(), applied: selected.map((i) => i.id), held }, null, 2)}\n`,
    );
    log(
      `APPLIED: ${selected.length}; held: ${held.length}. Commit ${loaded.receiptPath} with the result.`,
    );
    if (approved.length && !selected.length) fail('ALL_ITEMS_HELD', held.join(', '));
    return held.length && !kind.heldItemsCarryOver ? 1 : 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function leaf(ctx, name, args) {
  return ctx.command(process.execPath, [join(ctx.root, 'scripts', `${name}.mjs`), ...args]);
}
function unclaimed(ctx) {
  const status = JSON.parse(leaf(ctx, 'claim-plan', ['status', ctx.plan]));
  if (typeof status.held !== 'boolean') fail('CLAIM_STATUS_UNKNOWN', ctx.plan);
  if (status.held) fail('PLAN_CLAIMED', ctx.plan);
  return status;
}

function recordIdentity({ plan, gate, kind, proposal, dossier, items }) {
  return {
    plan,
    gate,
    kind,
    proposal: { path: proposal.path, sha256: proposal.sha256 },
    dossier: { path: dossier.path, sha256: dossier.sha256 },
    items: items
      .map(({ id, decision, payloadSha256, seedSha256, correction }) => ({
        id,
        decision,
        payloadSha256,
        seedSha256,
        correction,
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  };
}

function moveAfterRecord(ctx, gate, sha, log, afterMoveSnapshot) {
  const ready = (plan) => plan?.statusFolder === 'ready';
  const reportReady = () => {
    log(`READY: ${ctx.plan} is already in ready/`);
    return 0;
  };
  const card = approvalGateParkLine(gate, ctx.branch);
  const matchesSource = (plan) =>
    plan?.statusFolder === 'waiting-operator' && blockedByText(plan.text) === card;
  const requireSource = (plan) => {
    if (ready(plan))
      throw Object.assign(new Error('plan is already ready'), {
        code: 'APPROVAL_ALREADY_READY',
        fatal: true,
      });
    if (!matchesSource(plan))
      throw Object.assign(
        new Error(
          `expected the matching approval card in waiting-operator/, found ${plan.statusFolder}/`,
        ),
        {
          fatal: true,
        },
      );
  };
  const readPlan = () => readPlanSnapshot(ctx.root).readPlan(ctx.plan);
  try {
    if (ready(readPlan())) return reportReady();
    const mainDir = dirname(resolve(ctx.root, ctx.git(['rev-parse', '--git-common-dir']).trim()));
    const boardSources = {};
    movePlanInProcess({
      mainDir,
      planId: ctx.plan,
      boardSources,
      takeSnapshot: () => {
        const snapshot = readPlanSnapshotForWrite(mainDir, { boardSources });
        if (snapshot.source !== 'plans')
          fail('PLAN_STORE_REQUIRED', 'board move requires the plans store');
        afterMoveSnapshot?.();
        return snapshot;
      },
      claimStatus: unclaimed(ctx),
      requireSource,
    });
    return 0;
  } catch (error) {
    if (error.code === 'APPROVAL_ALREADY_READY') return reportReady();
    let recovery = `rerun record, or run node scripts/move-plan.mjs ${ctx.plan} ready once the lane allows`;
    let reason = error.message;
    try {
      const current = readPlan();
      if (ready(current)) return reportReady();
      if (current && !matchesSource(current))
        recovery = 'the operator must resolve the current lane or card before rerunning record';
    } catch (refreshError) {
      reason += `; could not refresh plan authority: ${refreshError.message}`;
    }
    fail(
      'MOVE_AFTER_RECORD_FAILED',
      `RECORD_PUBLISHED: ${sha} on ${ctx.branch}; board move to ready did not complete (${reason}); recover with: ${recovery}`,
    );
  }
}

async function recordGate(ctx, loaded, options, log, now, afterMoveSnapshot) {
  if (loaded.state === 'needs-proposal') fail('NEEDS_PROPOSAL', loaded.gate.id);
  unclaimed(ctx);
  const decisions = options.decisions
    ? JSON.parse(readFileSync(resolve(ctx.root, options.decisions), 'utf8'))
    : null;
  if (decisions && !Array.isArray(decisions.items))
    fail('INVALID_DECISIONS', 'expected {items:[{id, decision, correction?}]}');
  const overrides = new Map((decisions?.items ?? []).map((i) => [i.id, i]));
  if (
    overrides.size !== (decisions?.items.length ?? 0) ||
    [...overrides.keys()].some((id) => !loaded.items.some((i) => i.id === id))
  )
    fail('INVALID_DECISIONS', 'duplicate or unknown id');
  const items = [];
  for (const item of loaded.items) {
    const chosen = options.approveRecommended
      ? {
          decision: item.recommended ?? 'hold',
          ...(item.correction === undefined ? {} : { correction: item.correction }),
        }
      : (overrides.get(item.id) ?? { decision: 'hold' });
    const payload =
      chosen.decision === 'correct'
        ? await loaded.kind.correctedPayload?.({ ...loaded, item, correction: chosen.correction })
        : item.payload;
    if (payload === undefined) fail('INVALID_CORRECTION', item.id);
    items.push({
      id: item.id,
      name: item.name,
      decision: chosen.decision,
      payloadSha256: payloadSha256(payload),
      seedSha256: item.seedSha256,
      ...(chosen.correction === undefined ? {} : { correction: chosen.correction }),
    });
  }
  const record = validateRecord(
    {
      schema: RECORD_SCHEMA,
      plan: ctx.plan,
      gate: loaded.gate.id,
      kind: loaded.gate.kind,
      proposal: {
        path: loaded.gate.proposal,
        sha256: sha256(loaded.proposalText),
        branchSha: ctx.tip,
      },
      dossier: { path: loaded.gate.dossier, sha256: sha256(loaded.dossierText) },
      recordedAt: new Date(now).toISOString(),
      recordedBy: ctx.git(['var', 'GIT_AUTHOR_IDENT']).trim(),
      items,
    },
    { plan: ctx.plan, gate: loaded.gate, items: loaded.items },
  );
  printItems(record.items, log);
  if (
    loaded.state === 'approved' &&
    isDeepStrictEqual(recordIdentity(record), recordIdentity(loaded.record))
  ) {
    unclaimed(ctx);
    const sha = ctx.git(['log', '-1', '--format=%H', ctx.tip, '--', loaded.recordPath]).trim();
    log(`REUSED: ${sha} on ${ctx.branch}`);
    return moveAfterRecord(ctx, loaded.gate.id, sha, log, afterMoveSnapshot);
  }
  const temp = mkdtempSync(join(tmpdir(), 'approval-gate-index-'));
  let sha;
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(temp, 'index') };
    const content = `${JSON.stringify(record, null, 2)}\n`;
    ctx.git(['read-tree', ctx.tip], { env });
    const blob = ctx.git(['hash-object', '-w', '--stdin'], { input: content }).trim();
    ctx.git(['update-index', '--add', '--cacheinfo', '100644', blob, loaded.recordPath], { env });
    const tree = ctx.git(['write-tree'], { env }).trim();
    sha = ctx
      .git(['commit-tree', tree, '-p', ctx.tip], {
        input: `chore(approval): record ${ctx.plan}/${loaded.gate.id}\n`,
      })
      .trim();
    unclaimed(ctx);
    ctx.git(['push', 'origin', `${sha}:refs/heads/${ctx.branch}`]);
    log(`RECORDED: ${sha} on ${ctx.branch}`);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  return moveAfterRecord(ctx, loaded.gate.id, sha, log, afterMoveSnapshot);
}

async function parkGate(ctx, loaded, log) {
  if (loaded.state === 'needs-proposal') fail('NEEDS_PROPOSAL', loaded.gate.id);
  const current = ctx.git(['branch', '--show-current']).trim();
  if (current !== ctx.branch) fail('WRONG_BRANCH', `park from ${ctx.branch}`);
  for (const path of [loaded.gate.proposal, loaded.gate.dossier]) {
    if (ctx.git(['status', '--porcelain', '--', path]).trim()) fail('UNCOMMITTED_ARTIFACT', path);
    if (
      !existsSync(repoPath(ctx.root, path)) ||
      sha256(readFileSync(repoPath(ctx.root, path))) !== sha256(ctx.read(path))
    )
      fail('UNCOMMITTED_ARTIFACT', path);
  }
  ctx.git(['push', 'origin', `${ctx.tip}:refs/heads/${ctx.branch}`]);
  // Read the authoritative raw plan only after publishing the execution branch. --base-sha
  // protects against a concurrent plan edit; do not replace it with HEAD's blob.
  ctx.git(['fetch', '--quiet', 'origin', 'master']);
  const plan = planAt(ctx, 'origin/master', ctx.plan);
  const heading = `## Approval gate ${loaded.gate.id}`;
  const section = [
    heading,
    '',
    `Branch: ${ctx.branch}`,
    `Proposal: ${loaded.gate.proposal} (sha256 ${sha256(loaded.proposalText)})`,
    `Dossier: ${loaded.gate.dossier} (sha256 ${sha256(loaded.dossierText)})`,
    `Items: ${loaded.items.length}`,
    '',
    ...loaded.items.map((i) => `- ${i.name} (${i.id}): ${i.recommended ?? 'hold'}`),
    '',
  ].join('\n');
  const start = plan.body.indexOf(`\n${heading}\n`);
  const next = start < 0 ? -1 : plan.body.indexOf('\n## ', start + heading.length + 2);
  // plan 8627: the card park says why it waits, what to do and what happens then.
  const body = writeWhySection(
    start < 0
      ? `${plan.body.trimEnd()}\n\n${section}`
      : `${plan.body.slice(0, start)}\n${section}${next < 0 ? '' : plan.body.slice(next)}`,
    {
      yours: `Only you can sign off what this work proposes (${loaded.items.length} item(s)) before it is used.`,
      youDo: `Open ${loaded.gate.dossier} and approve or hold each item.`,
      then: 'Once your decisions are recorded the plan goes back to the build queue and the approved items are applied.',
    },
  );
  const temp = mkdtempSync(join(tmpdir(), 'approval-gate-park-'));
  try {
    const file = join(temp, 'body.md');
    writeFileSync(file, body);
    leaf(ctx, 'edit-plan', [ctx.plan, '--body', file, '--base-sha', plan.blobSha]);
    leaf(ctx, 'move-plan', [
      ctx.plan,
      'waiting-operator',
      '--blocked-by',
      approvalGateParkLine(loaded.gate.id, ctx.branch),
      '--unblock',
      'decision',
    ]);
    const result = JSON.parse(leaf(ctx, 'release-claim', ['release', ctx.plan]));
    if (!result.released && result.reason !== 'unheld') fail('CLAIM_RELEASE_FAILED', result.reason);
    log(`PARKED: ${ctx.plan}/${loaded.gate.id}`);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  return 0;
}

export async function main(
  argv = process.argv.slice(2),
  {
    root = repoRootFrom(dirname(fileURLToPath(import.meta.url))),
    run = defaultRun,
    log = console.log,
    now = Date.now(),
    afterMoveSnapshot,
  } = {},
) {
  const flagSpec = {
    label: 'USAGE',
    subcommand: true,
    strict: {
      usage:
        'approval-gate.mjs status|park|record|apply <plan> [--gate <id>] [--approve-recommended|--decisions <file>]',
      requireValues: true,
      domains: { gate: { pattern: TOKEN }, decisions: { pattern: /^(?!--)/ } },
      subcommands: {
        status: { min: 1, max: 1, value: ['gate'] },
        park: { min: 1, max: 1, value: ['gate'] },
        apply: { min: 1, max: 1, value: ['gate'] },
        record: {
          min: 1,
          max: 1,
          value: ['gate', 'decisions'],
          boolean: ['approve-recommended'],
          exclusive: [['approve-recommended', 'decisions']],
        },
      },
    },
  };
  // Strict validation cannot reject repeats yet; preserve the single-value contract.
  const seenFlags = new Set();
  const rest = argv.slice(2);
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i].slice(2).split('=', 1)[0];
    if (seenFlags.has(flag)) fail('REPEATED_FLAG', `--${flag} may only be provided once`);
    seenFlags.add(flag);
    if (['gate', 'decisions'].includes(flag) && !rest[i].includes('=')) i++;
  }
  const {
    cmd: verb,
    positionals: [arg],
    flags,
  } = parseFlags(argv, flagSpec);
  // Refuse before *any* git, file, or leaf operation in an unattended environment.
  if (verb === 'record' && isCloudSession())
    fail('REMOTE_RECORD_REFUSED', 'record requires a local attended sitting');
  const options = { ...flags, approveRecommended: flags['approve-recommended'] };
  // Strict supports exclusivity but cannot require at least one of two flags.
  if (verb === 'record' && !options.approveRecommended && !options.decisions)
    fail('USAGE', 'record needs exactly one decision source');
  const rt = runtime(root, run);
  if (verb === 'record') rt.git(['fetch', '--quiet', 'origin', 'master']);
  const ctx = await context(rt, arg, {
    refreshBranch: ['record', 'apply'].includes(verb),
    readCurrentBranch: verb !== 'record',
  });
  if (['record', 'park'].includes(verb) && ['master', 'main'].includes(ctx.branch))
    fail('NO_ADOPT_BRANCH', 'record and park require an execution branch');
  if (verb === 'apply') assertApplyCheckout(ctx);
  const gates = [];
  for (const gate of ctx.gates) gates.push(await loadGate(ctx, gate, now));
  if (verb === 'status') {
    for (const gate of gates)
      if (!options.gate || options.gate === gate.gate.id)
        log(
          `${gate.gate.id}: ${gate.state}${gate.reason ? ` (${gate.reason})` : ''}${gate.state === 'applied' && gate.exempt ? ` (exempt: ${gate.exempt})` : ''}${gate.held?.length ? `; held: ${gate.held.join(', ')}${gate.carried ? ' (carried to the next proposal)' : ''}` : ''}${gate.refusal && gate.state !== 'applied' ? `; refused: ${gate.refusal}` : ''}; branch: ${ctx.branch}`,
        );
    if (options.gate && !gates.some((g) => g.gate.id === options.gate))
      fail('UNKNOWN_GATE', options.gate);
    return 0;
  }
  if (!options.gate) {
    if (gates.length !== 1)
      fail(
        'USAGE',
        `--gate is required when no single gate can be derived; gates: ${gates.map((g) => g.gate.id).join(', ') || '(none)'}`,
      );
    options.gate = gates[0].gate.id;
  }
  const loaded = ensureOrder(gates, options.gate);
  if (verb === 'apply') return applyGate(ctx, loaded, log);
  if (verb === 'record') return recordGate(ctx, loaded, options, log, now, afterMoveSnapshot);
  return parkGate(ctx, loaded, log);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = await main();
  } catch (e) {
    console.error('approval-gate:', e.message);
    process.exitCode = 1;
  }
}
