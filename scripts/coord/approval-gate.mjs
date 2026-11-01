#!/usr/bin/env node
// A git-backed approval protocol. Project policy enters only through the configured registry.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { repoRootFrom } from './scripts-anchor.mjs';
import { readFrontmatterScalar } from './build-index-lib.mjs';
import { parseFlags } from './parse-flags.mjs';
import { isCloudSession } from './session-env.mjs';
import { readPlanSnapshot, resolvePlanBase } from './plan-store-ref.mjs';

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
function runtime(root, run) {
  function command(file, args, options = {}) {
    if (typeof file !== 'string' || !Array.isArray(args) || args.some((a) => typeof a !== 'string'))
      fail('INVALID_ARGV', 'expected file and string args');
    const result = run(file, args, {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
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
  const adopt = plan.body.match(/^adoptBranch:\s*['"]?([^\s'"\r\n]+)['"]?\s*$/m)?.[1];
  // A first park precedes the ready/ move that stamps adoptBranch. Its handoff
  // is therefore the branch locator for the very first attended sitting.
  const parkedBranches = new Set(
    [...plan.body.matchAll(/^## Approval gate [^\r\n]+\r?\n([\s\S]*?)(?=^## |$(?![\s\S]))/gm)]
      .map((match) => match[1].match(/^Branch:\s*([^\s\r\n]+)\s*$/m)?.[1])
      .filter(Boolean),
  );
  if (!adopt && parkedBranches.size > 1)
    fail('AMBIGUOUS_BRANCH', 'approval handoffs name different branches');
  const branch = adopt ?? [...parkedBranches][0] ?? current;
  if (!branch) fail('NO_ADOPT_BRANCH', 'use a plan branch or an adoptBranch plan');
  rt.git(['check-ref-format', '--branch', branch]);
  if (refreshBranch) {
    try {
      rt.git(['fetch', '--quiet', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
    } catch (e) {
      fail('BRANCH_FETCH_FAILED', `${branch}; ${e.message}`);
    }
  }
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
  const recordText = ctx.maybeBlob(ctx.tip, recordPath);
  if (recordText === null) return loaded;
  try {
    // A receipt belongs to its record, whose scope may differ from a new proposal.
    const record = validateRecord(JSON.parse(recordText), { plan: ctx.plan, gate });
    const receiptText = ctx.maybeBlob(ctx.tip, receiptPath);
    const receipt = receiptText === null ? null : JSON.parse(receiptText);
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
      // the loaded gate so apply also requires a fresh attended record.
      if (validReceipt) return loaded;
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
    const expiry = kind.expiryDays ?? DEFAULT_EXPIRY_DAYS;
    if (!Number.isFinite(expiry) || expiry <= 0) fail('INVALID_EXPIRY', gate.kind);
    let reason =
      record.dossier.sha256 !== sha256(dossierText)
        ? 'DOSSIER_SHA_MISMATCH'
        : now - Date.parse(record.recordedAt) > expiry * 86400000 ||
            Date.parse(record.recordedAt) > now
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
    if (validReceipt && receipt.held?.length) reason ??= 'ITEMS_HELD';
    return {
      ...loaded,
      record,
      recordText,
      state: reason ? 'stale' : validReceipt ? 'applied' : 'approved',
      reason,
      held: reason === 'ITEMS_HELD' ? receipt.held : [],
    };
  } catch (e) {
    return { ...loaded, state: 'stale', reason: `INVALID_RECORD: ${e.message}` };
  }
}

function printItems(items, log) {
  for (const item of items)
    log(`${item.name} (${item.id}): ${item.decision ?? item.recommended ?? 'hold'}`);
}

function ensureOrder(gates, id) {
  const index = gates.findIndex((g) => g.gate.id === id);
  if (index < 0) fail('UNKNOWN_GATE', id);
  const blocked = gates.slice(0, index).find((g) => !['approved', 'applied'].includes(g.state));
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
  if (!loaded.record) fail('NO_RECORD', loaded.reason ?? loaded.gate.id);
  if (loaded.state === 'stale') fail(loaded.reason, loaded.gate.id);
  if (loaded.state === 'applied') {
    log(`ALREADY_APPLIED: ${loaded.gate.id}`);
    return 0;
  }
  const { kind, record } = loaded;
  const approved = record.items.filter((i) => i.decision !== 'hold');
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
    writeFileSync(
      path,
      `${JSON.stringify({ schema: 'approval-apply-v1', recordSha256: sha256(loaded.recordText), appliedAt: new Date().toISOString(), applied: selected.map((i) => i.id), held }, null, 2)}\n`,
    );
    log(
      `APPLIED: ${selected.length}; held: ${held.length}. Commit ${loaded.receiptPath} with the result.`,
    );
    if (approved.length && !selected.length) fail('ALL_ITEMS_HELD', held.join(', '));
    return held.length ? 1 : 0;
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
}

async function recordGate(ctx, loaded, options, log, now) {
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
  const temp = mkdtempSync(join(tmpdir(), 'approval-gate-index-'));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(temp, 'index') };
    const content = `${JSON.stringify(record, null, 2)}\n`;
    ctx.git(['read-tree', ctx.tip], { env });
    const blob = ctx.git(['hash-object', '-w', '--stdin'], { input: content }).trim();
    ctx.git(['update-index', '--add', '--cacheinfo', '100644', blob, loaded.recordPath], { env });
    const tree = ctx.git(['write-tree'], { env }).trim();
    const sha = ctx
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
  leaf(ctx, 'move-plan', [ctx.plan, 'ready']);
  return 0;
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
  const body =
    start < 0
      ? `${plan.body.trimEnd()}\n\n${section}`
      : `${plan.body.slice(0, start)}\n${section}${next < 0 ? '' : plan.body.slice(next)}`;
  const temp = mkdtempSync(join(tmpdir(), 'approval-gate-park-'));
  try {
    const file = join(temp, 'body.md');
    writeFileSync(file, body);
    leaf(ctx, 'edit-plan', [ctx.plan, '--body', file, '--base-sha', plan.blobSha]);
    leaf(ctx, 'move-plan', [
      ctx.plan,
      'waiting-operator',
      '--blocked-by',
      `[axis: data-ruling] Review approval gate ${loaded.gate.id} on ${ctx.branch}; record the decisions.`,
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
          `${gate.gate.id}: ${gate.state}${gate.reason ? ` (${gate.reason})` : ''}${gate.held?.length ? `; held: ${gate.held.join(', ')}` : ''}; branch: ${ctx.branch}`,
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
  if (verb === 'record') return recordGate(ctx, loaded, options, log, now);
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
