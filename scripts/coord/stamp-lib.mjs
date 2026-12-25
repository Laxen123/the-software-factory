#!/usr/bin/env node
import {
  JUDGED_LANES,
  makeLaneVerdictMemo,
  judgeRunnerFromEnv,
  stampVerdict,
  laneNote,
} from './operator-lane-judge.mjs';
import { writeWhySection, WHY_HEADING } from './plan-body-state.mjs';
import { validationPlanIo } from './board-view.mjs';
import { pauseClaimIfActive } from './ref-lease.mjs';
import { planIdOf } from './claim-plan-lib.mjs';
import {
  planStoreWrite as coordWrite,
  readPlanSnapshot,
  storedRecordText,
} from './plan-store-ref.mjs';
// scripts/coord/stamp-lib.mjs — the ONE atomic frontmatter-axis stamp core (plan 1797).
//
// stamp-exec-model.mjs (plan 1292) and stamp-cloud-exec.mjs (plan 1781) each carried a
// verbatim copy of the same ~55-line atomic coord-checkout stamp spine: snapshot bytes →
// mutate → pathspec commit with the Coord-Write trailer → push (masterPushSpec) → on ANY
// throw, path-scoped rollback (`reset --soft HEAD~1` + per-path resets + byte-exact
// restore) with non-ff detection for withRetry. That push/rollback path has been re-fixed
// repeatedly (plans 868, 492, 989) — every fix had to be applied and tested TWICE, and the
// next `stamp-<axis>` tool (stage/specReview are candidates) would have copy-pasted a
// third time. This module extracts the spine once; the per-axis tools keep only their CLI
// surface, their pure body-mutation helpers, and their output lines, and delegate the
// atomic core here via closures.
//
// stampFrontmatterAxis(opts) — resolve the plan, stamp it, commit + push atomically.
//   tool          — the CLI's name ('stamp-exec-model' | 'stamp-cloud-exec' | a future
//                   stamp-<axis>): prefixes every error, names the Coord-Write trailer,
//                   and attributes the assertStampableStatus refusal (plan-1781 review
//                   finding [3] — the hardcoded prefix misattributed a stamp-cloud-exec
//                   refusal to stamp-exec-model).
//   idOrName      — plan id or basename, resolved via resolvePlanRel(lsPlans(...)) among
//                   pending-approval/, ready/, waiting-*/ (in-progress/ and archive/ are
//                   REFUSED — assertStampableStatus, before any filesystem mutation: the
//                   plan-486 discipline that a disallowed status must never strand a
//                   half-applied rename).
//   dry           — print the planned ops (dryPreview lines + the shared commit/push
//                   tail) and mutate nothing.
//   preflight     — optional (body, ctx) => void, THROW to refuse. A per-axis gate on the
//                   plan's own body (stamp-cloud-exec's plan-2151 `.claude/` gate). The lib
//                   owns only WHEN it runs; the rule itself stays in the axis tool. Three
//                   properties the axis tool cannot get by reading the plan itself, and the
//                   reason this hook exists rather than a pre-check in the CLI (plan 2151
//                   review, findings 1-3): it runs (a) on the origin/master tip's body, never
//                   MAIN's possibly stale working tree; (b) AFTER assertStampableStatus, so an
//                   in-progress/ or archive/ plan gets the STATUS refusal rather than a
//                   misleading axis-gate one; (c) BEFORE the --dry branch and before anything
//                   is published, so a dry run reports the same refusal a real stamp would and
//                   a refusal publishes nothing. A throw here surfaces immediately.
//   postPush       — optional (ctx, result) => void, called ONCE after master carries the stamp,
//                   never on --dry. Plan 3919 puts cross-ref mutation here because preflight is
//                   re-run whenever the tip moves: mutating there could leave "origin renamed but
//                   the plan file was not." Durable plan bytes come first; dependent remote refs
//                   follow.
//   mutateBody    — (body, ctx) => newBody. The axis's whole content edit (frontmatter
//                   upsert + any body banner work), pure string→string.
//   commitSubject — (ctx) => the one-line commit subject; the lib appends the
//                   `Coord-Write: <tool>` trailer.
//   dryPreview    — (ctx) => string[] of axis-specific `[dry]` lines (set-key lines, the
//                   git-mv/no-rename line, banner lines). The lib prints them, then the
//                   shared `[dry] commit:` / `[dry] git push` tail.
//   regenIndex    — accepted for compatibility; plan lists render on read (plan 5401).
//   healLabel     — accepted for compatibility; there is no post-push heal commit.
//
// ctx (built by the producer, re-derived fresh whenever the origin/master tip moves):
//   { oldRel, newRel, basename, newBasename, status, renamed, move, mainDir }.
// Returns that ctx plus { dry: true } or { pushed: true, stampSha } — the caller prints its
// own final summary line from it.
//
// Isolation (plan 5400 Phase 2 step B): the stamp is ONE coordWrite — computed from blobs
// against the origin/master tip, never a checkout — so it never touches MAIN, takes no
// coord-write lock and has no rollback to get wrong (it publishes whole or not at all).

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
// plan 6822: the exact-thread rollout lookup Sol's watchdog already uses (filename suffix
// `-<threadId>.jsonl`, never "the newest file").
import { rolloutForThread } from './sol-run.mjs';
import { resolveMain } from './coord-git.mjs';
// plan 5400 Phase 2 step B: the stamp reads the origin/master tip through an io (no checkout).
import { ioFromReader, overlayIo } from './tree-io.mjs';
import { blockerSetNotes } from './blocked-by-lib.mjs';
import { formatContents } from './format-transform.mjs';
// statusOf/PLANS_PREFIX come from move-plan.mjs too — the one source of truth for
// "which folder is this path in" (its own export rationale), never a re-rolled copy.
// plan 3973 (T2): the combined stamp+move form re-runs move-plan's OWN lane-entry gates
// and board-ref repathing rather than re-deriving them — see stampImpl's `opts.move`
// handling below and the plan's Design § T2 / Execution notes for the reuse contract.
// `assertBlockedByOk` (the --blocked-by argv-shape check) is deliberately NOT re-run
// here: it is a pure argv validation, not a body-dependent gate, and stays the CALLER's
// job (mirroring move-plan.mjs's own mainImpl, which runs it before resolveMain() even) —
// stamp-exec-model.mjs validates it in its own argv check before ever reaching this module.
import {
  lsPlans,
  resolvePlanRel,
  statusOf,
  PLANS_PREFIX,
  parseMoveTarget,
  previousOperatorLaneParks,
  projectedBoardSync,
  boardModeFor,
  describeBoardSync,
  setStatus,
  stampOperatorExitSpendYes,
  printOperatorExitSpendYes,
  assertCombinedMoveTarget,
  WAITING_RX,
  // plan 3973 review fix (round 2, R1 — findings e5c145/c6fc99): the claim-holder READ
  // sequence (claimedIdOfBasename → planStatus) lives in ONE place, shared with
  // move-plan.mjs's own guard, instead of a hand-duplicated copy here.
  // Round-3 review fix (finding e91eef): the MESSAGE is now built by that same module's
  // claimHolderError too — parameterized (tool/hasForceOverride/guidance) instead of this
  // module keeping a second copy (the retired combinedMoveClaimHolderError) of its
  // predicate and phrasing.
  readClaimHolderStatus,
  claimHolderError,
} from './move-plan.mjs';
// The SAME coordination-identity resolver move-plan.mjs's own guard uses, so a self-held
// claim is recognized identically by both the standalone and combined move paths.
import { coordinationSessionId } from './coord-session-id.mjs';
// plan 5728: the one lane-entry predicate, shared with move-plan.
import {
  readPlanRecord,
  admissionBlockers,
  blockedByNamesPlanBlocker,
  throwFirstBlocker,
} from './plan-record.mjs';
import { readOperatorSpendCeilingUsd } from './drain-run.mjs';
// The ONE authority for a claim ref's name (plan 3973 review fix) — never a hand-built
// `refs/claims/<id>` string.
import { claimRef } from './coord-refs.mjs';
// The same board-invariant gate move-plan.mjs runs against its own post-mutation tree
// (plan 2378) — judged here against the SAME post-mutation tree, so a combined
// stamp+move can never leave a board/plan-state contradiction move-plan alone would
// have caught.
import { assertBoardInvariants } from './board-write-gate.mjs';
// Which `opts.move` targets this combined form supports is move-plan.mjs's COMBINED_MOVE_TARGETS
// (plan 5730: setStatus / assertCombinedMoveTarget own it). archive/parked need machinery —
// terminal stamping, stale-archive-dup cleanup, the plan-2818 "a terminal park releases its own
// claim" nudge — and in-progress/pending-approval re-enter or freeze; this form carries none.
// The ORDINARY claim-holder guard (plan 2082) DOES run for every supported target; see the guard
// inside stampImpl's `needsPreflight` block below.
import { assertStampableStatus } from './exec-model-stamp.mjs';
import { resolveConfigDir } from './coord-config.mjs';

// Round-3 review fix (finding e91eef): the combined stamp+move claim-holder refusal now
// reuses move-plan.mjs's own claimHolderError (parameterized for exactly this) instead of
// keeping a second hand-duplicated predicate/phrasing copy (the retired
// combinedMoveClaimHolderError) — only the two things that genuinely differ for this
// tool are supplied at the call site below: `tool` (the actual --move companion's name,
// never "move-plan:") and this guidance sentence, since the combined form has NO claim
// override of its own (see stamp-exec-model.mjs's own header on why that escape hatch
// stays on the standalone tool) — the real way through is dropping --move and running
// move-plan.mjs directly, which DOES have --force.
function combinedMoveGuidance(planId, targetStatus) {
  return (
    `The combined --move form has no claim override of its own — if the move is ` +
    `operator-directed, drop --move and run \`node scripts/move-plan.mjs ${planId} ` +
    `${targetStatus ?? '<target>'} --force\` directly instead; otherwise coordinate with ` +
    `the holder, or release a dead session's claim first: node scripts/release-claim.mjs ` +
    `release ${planId} --force`
  );
}

// --- plan 3609: spec-pass cost capture (E1/E2) -----------------------------
//
// The session's own token spend at stamp time, read from its Claude Code transcript. Lives
// HERE (not stamp-exec-model.mjs) because it is a per-stamp-axis-agnostic env/fs read — a
// future stamp-<axis> tool wanting the same figure gets it for free — and it needs nothing
// this module doesn't already import (it does NOT touch git; the coord-checkout isolation
// stays entirely on the caller's side).
//
// Resolution (plan body § E1, verified on this machine 2026-09-01):
//   ${CLAUDE_CONFIG_DIR ?? ~/.claude}/projects/<any-slug>/${CLAUDE_CODE_SESSION_ID}.jsonl
// The harness does not hand a Bash-invoked script its transcript path (that's a hook-only
// stdin field); CLAUDE_CODE_SESSION_ID is this exact env var name — plan 958 found the prior
// name, CLAUDE_SESSION_ID, is unset (see claim-plan.mjs's own citation of that finding). The
// project-slug directory is named for the session's LAUNCH cwd, which is not derivable from
// process.cwd() (a worktree-launched session's slug differs from its own cwd) — so every slug
// directory under projects/ is scanned rather than computed; the session id is globally
// unique, so the scan is unambiguous by construction, i.e. it is the glob the plan specifies.
//
// ANY failure — CLAUDE_CODE_SESSION_ID unset, the projects dir missing/unreadable, no matching
// transcript file, an unparsable transcript — returns `null`, WARNs once, and never throws:
// the caller (stamp-exec-model.mjs) writes that straight through as the literal `specCost:
// null`. A missing cost must NEVER be recorded as zero — the same lesson the spec-pass-effort
// miner already learned with `bouncesKnown`: a silently-zeroed unknown renders as a
// clean-looking lie, worse than an honest "don't know".
//
// Every fs access is injectable for the same reason every other helper here is (mid-walk-race
// testability elsewhere in this repo) — a fixture transcript in a temp dir, pointed to via the
// `configDir`/`sessionId` params, is the whole test surface; no real $HOME touch needed.
//
// Review round 1 finding [2]: the $CLAUDE_CONFIG_DIR-else-~/.claude decision is NOT hand-rolled
// here — `resolveConfigDir()` (coord-config.mjs) is the seam built to stop exactly that, after
// orchestrator-budget/orchestrator-usage-refresh/orchestrate-dryrun/claim-plan each carried their
// own copy and could drift apart. `configDir` stays injectable for the fixture tests; it simply
// DEFAULTS through the shared seam instead of re-deriving it. No cycle: coord-config.mjs imports
// only coord-git.mjs, which this module already depends on (orchestrator-budget.mjs does the same).
//
// Plan 6486 (S1): a spec pass that gives each plan its own helper stamps that HELPER's work, not
// the main session's running total. The main session passes the helper's `agentId` (the Agent
// tool's result names it); the helper's transcript is then
//   ${configDir}/projects/<any-slug>/${CLAUDE_CODE_SESSION_ID}/subagents/agent-<agentId>.jsonl
// (measured 2026-11-21 on a local Windows box and again on a cloud box by plan 6486's T0 — the
// same path both places; scripts/hooks/lib/subject-index.mjs builds the same one). It is summed
// with the same loop, and the result carries `agentId` so specCostFrontmatterValue stamps it as
// one plan's whole cost (`cumulative: false`). A helper file that cannot be found warns and
// returns null like a missing session file: it NEVER falls back to the main session's total.
const AGENT_ID_RX = /^[A-Za-z0-9_-]+$/;
export function resolveSpecPassCost({
  sessionId = process.env.CLAUDE_CODE_SESSION_ID,
  agentId = null,
  configDir = resolveConfigDir(),
  readdir = readdirSync,
  readFile = readFileSync,
  exists = existsSync,
  warn = (msg) => console.error(msg),
} = {}) {
  try {
    if (!sessionId) throw new Error('CLAUDE_CODE_SESSION_ID is not set');
    if (agentId != null && !AGENT_ID_RX.test(String(agentId)))
      throw new Error(`helper id ${JSON.stringify(agentId)} is not a plain agent id`);
    const transcriptName =
      agentId != null
        ? join(sessionId, 'subagents', `agent-${agentId}.jsonl`)
        : `${sessionId}.jsonl`;
    const projectsDir = join(configDir, 'projects');
    let slugs;
    try {
      slugs = readdir(projectsDir, { withFileTypes: true }).filter((e) => e.isDirectory());
    } catch (e) {
      throw new Error(`cannot read ${projectsDir}: ${e.message}`);
    }
    let transcriptPath = null;
    for (const slug of slugs) {
      const candidate = join(projectsDir, slug.name, transcriptName);
      if (exists(candidate)) {
        transcriptPath = candidate;
        break;
      }
    }
    if (!transcriptPath)
      throw new Error(
        agentId != null
          ? `no transcript found for helper ${agentId} of session ${sessionId} under ${projectsDir}`
          : `no transcript found for session ${sessionId} under ${projectsDir}`,
      );
    const text = readFile(transcriptPath, 'utf8');
    let inSum = 0;
    let outSum = 0;
    let cacheReadSum = 0;
    let cacheWriteSum = 0;
    // Most-frequent `message.model` among the summed records — a session can switch models
    // mid-run (a fallback, an explicit /model), and the cumulative sum below does not
    // separate by model, so a single representative label is the honest amount of precision.
    const modelCounts = new Map();
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        // A partial/corrupt line — most plausibly the file's own last line, mid-append by the
        // still-live session reading itself — is SKIPPED, not fatal to the whole read.
        continue;
      }
      if (!rec || rec.type !== 'assistant') continue;
      const usage = rec.message && rec.message.usage;
      if (!usage) continue;
      inSum += usage.input_tokens || 0;
      outSum += usage.output_tokens || 0;
      cacheReadSum += usage.cache_read_input_tokens || 0;
      cacheWriteSum += usage.cache_creation_input_tokens || 0;
      const model = rec.message.model;
      if (model) modelCounts.set(model, (modelCounts.get(model) || 0) + 1);
    }
    let model = null;
    let best = -1;
    for (const [m, c] of modelCounts) {
      if (c > best) {
        best = c;
        model = m;
      }
    }
    const usage = {
      in: inSum,
      out: outSum,
      cacheRead: cacheReadSum,
      cacheWrite: cacheWriteSum,
      model,
      sessionId,
    };
    if (agentId != null) usage.agentId = String(agentId);
    return usage;
  } catch (e) {
    warn(
      `stamp-lib: WARN — could not resolve spec-pass cost (${e.message}) — recording specCost: null`,
    );
    return null;
  }
}

// The literal frontmatter VALUE text for a `specCost:` line (E2): a single-quoted JSON string
// (the same quoting `summary:` uses) when `usage` (resolveSpecPassCost()'s return) is known, or
// the bare literal `null` when it is not — never a quoted `"null"`, which would read back as the
// STRING "null" rather than the YAML null every consumer expects. `usd` stays `null` until a
// committed per-model price table exists (out of scope for this plan — see its § Out of scope).
//
// Plan 6486: a helper-resolved usage (it carries `agentId`) is one plan's WHOLE cost, so it is
// stamped with that `agentId` and `cumulative: false`; a main-session usage keeps today's form
// byte for byte.
export function specCostFrontmatterValue(usage) {
  if (!usage) return 'null';
  const { in: inTok, out, cacheRead, cacheWrite, model, sessionId, agentId } = usage;
  const value = { in: inTok, out, cacheRead, cacheWrite, model, sessionId };
  if (agentId != null) {
    value.agentId = agentId;
    value.cumulative = false;
  } else {
    value.cumulative = true;
  }
  value.usd = null;
  return `'${JSON.stringify(value)}'`;
}

// --- plan 6822: a native Codex spec-pass helper's review identity and cost --------------
//
// A Codex spec pass defaults to a fresh `gpt-6.3-astra` helper per plan at xhigh effort (plan 7939).
// The resolver verifies the actual plan helper's model and effort, including approved overrides.
// The review is recorded in that child's own rollout at
// `${CODEX_HOME ?? ~/.codex}/sessions/**/rollout-*-<child thread id>.jsonl`. rolloutForThread
// finds it by exact thread id. This path is separate from resolveSpecPassCost. A missing Codex
// record never falls back to a Claude transcript or the parent's usage.
//
// Identity (all must hold, or the review is INCOMPLETE and the caller stamps nothing):
//   - a `session_meta` record whose payload.id is the child thread id;
//   - its spawn source names the parent: payload.source.subagent.thread_spawn.parent_thread_id
//     equals the parent's own CODEX_THREAD_ID;
//   - its agent path (thread_spawn.agent_path, or payload.agent_path) equals the path the
//     parent's spawn returned;
//   - every `turn_context` record ran the expected model and effort (payload.model,
//     payload.effort), and there is at least one;
//   - the child's last turn completed without an error (event_msg task_complete).
// (Checked against codex-cli 0.172.0: a real rollout's turn_context carries `model` and
// `effort`, its turns are bracketed by task_started/task_complete; the binary's
// SubAgentSource::ThreadSpawn serializes as source.subagent.thread_spawn with parent_thread_id
// and agent_path. A real spawned-child rollout is still to be read by the local smoke.)
// The field names are the Codex rollout's own; one place reads them (codexRolloutIdentity).
//
// Usage: the LAST complete `event_msg` token_count snapshot (payload.info.total_token_usage is
// cumulative for the child). Disjoint channels: in = input - cached, cacheRead = cached,
// out = output (reasoning tokens are already inside output), cacheWrite = 0; the stored channels
// must sum to the snapshot's own total_tokens. Missing, unreadable or inconsistent usage on a
// verified child leaves the cost unknown (null), with one warn line: the stamp still goes ahead.
export function codexSessionsDir(env = process.env) {
  return join(env.CODEX_HOME || join(homedir(), '.codex'), 'sessions');
}

const CODEX_TOKEN_FIELDS = [
  'input_tokens',
  'cached_input_tokens',
  'output_tokens',
  'reasoning_output_tokens',
  'total_tokens',
];

// Review round 1: only the FINAL line may be partial (a live rollout mid-append); a malformed
// line anywhere before it is counted, so a truncated snapshot never passes as the last one.
function codexRolloutRecords(text) {
  const records = [];
  const lines = String(text).split('\n');
  let malformedBeforeEnd = 0;
  let partialTail = false;
  lines.forEach((line, i) => {
    if (!line.trim()) return;
    try {
      const rec = JSON.parse(line);
      if (rec && typeof rec === 'object') records.push(rec);
    } catch {
      if (i < lines.length - 1) malformedBeforeEnd++;
      else partialTail = true;
    }
  });
  return { records, malformedBeforeEnd, partialTail };
}

// Review round 1: the child's last turn must have finished cleanly. A real rollout (codex-cli
// 0.172.0) brackets every turn with event_msg task_started / task_complete, and a failed turn
// still writes task_complete, carrying `error`.
function codexCompletion(records, childId) {
  let last = null;
  for (const r of records) {
    const t = r.type === 'event_msg' ? r.payload?.type : null;
    if (t === 'task_started' || t === 'task_complete' || t === 'turn_aborted') last = r.payload;
  }
  if (!last || last.type !== 'task_complete')
    return `child ${childId}'s last turn did not complete`;
  if (last.error) return `child ${childId}'s last turn ended with an error`;
  return null;
}

// Returns null when the identity holds, else the reason it does not.
function codexRolloutIdentity(records, { childId, parentId, agentPath, model, effort }) {
  const meta = records.find((r) => r.type === 'session_meta' && r.payload?.id === childId);
  if (!meta) return `no session_meta for child ${childId}`;
  const spawn = meta.payload?.source?.subagent?.thread_spawn;
  if (!spawn) return `child ${childId} was not spawned as a sub-agent thread`;
  if (spawn.parent_thread_id !== parentId)
    return `child ${childId} has parent ${JSON.stringify(spawn.parent_thread_id ?? null)}, not ${parentId}`;
  const path = spawn.agent_path ?? meta.payload.agent_path ?? null;
  if (path !== agentPath)
    return `child ${childId} has agent path ${JSON.stringify(path)}, not ${JSON.stringify(agentPath)}`;
  return codexTurnsError(records, { childId, model, effort });
}

// plan 8815: a review a Claude session started with `codex exec` is a top-level run, so it has no
// parent thread or agent path. It is bound to its plan by its own brief instead: one prompt must hold
// the spec-pass goal, and every `Plan:` line and `on plan <id>` goal in ANY prompt must name this plan.
function codexRunBindingError(records, { runId, planId }) {
  const meta = records.find((r) => r.type === 'session_meta' && r.payload?.id === runId);
  if (!meta) return `no session_meta for run ${runId}`;
  if (meta.payload.source !== 'exec') return `run ${runId} is not a top-level codex exec run`;
  const prompts = records
    .filter((r) => r.type === 'response_item' && r.payload?.role === 'user')
    .map((r) => (r.payload.content ?? []).map((c) => c?.text ?? '').join('\n'))
    .join('\n');
  if (!/run spec-pass steps 1 to 4/i.test(prompts)) return `run ${runId} holds no spec-pass brief`;
  const planLines = [...prompts.matchAll(/^\s*Plan:\s*(\d+)/gim)].map((m) => m[1]);
  if (planLines.length === 0) return `run ${runId} names no plan in its brief`;
  const goals = [...prompts.matchAll(/run spec-pass steps 1 to 4[^\n]*? on plan (\d+)/gi)];
  const other = [...planLines, ...goals.map((m) => m[1])].find((n) => Number(n) !== Number(planId));
  if (other) return `run ${runId} reviewed plan ${other}, not ${planId}`;
  return null;
}

function codexTurnsError(records, { childId, model, effort }) {
  const turns = records.filter((r) => r.type === 'turn_context');
  if (turns.length === 0) return `child ${childId} has no turn_context record`;
  for (const t of turns) {
    if (t.payload?.model !== model || t.payload?.effort !== effort)
      return (
        `child ${childId} ran ${JSON.stringify(t.payload?.model ?? null)}/` +
        `${JSON.stringify(t.payload?.effort ?? null)}, not ${model}/${effort}`
      );
  }
  return null;
}

function codexLastUsage(records) {
  let last = null;
  for (const r of records) {
    if (r.type !== 'event_msg' || r.payload?.type !== 'token_count') continue;
    const total = r.payload?.info?.total_token_usage;
    if (total && typeof total === 'object') last = total;
  }
  if (!last) throw new Error('no token_count snapshot');
  for (const f of CODEX_TOKEN_FIELDS)
    if (!Number.isInteger(last[f]) || last[f] < 0)
      throw new Error(`token_count field ${f} is not a non-negative integer`);
  const t = last;
  if (t.cached_input_tokens > t.input_tokens) throw new Error('cached input exceeds input');
  if (t.reasoning_output_tokens > t.output_tokens) throw new Error('reasoning exceeds output');
  const inTok = t.input_tokens - t.cached_input_tokens;
  if (inTok + t.cached_input_tokens + t.output_tokens !== t.total_tokens)
    throw new Error(`channels sum to ${t.input_tokens + t.output_tokens}, not ${t.total_tokens}`);
  return { in: inTok, out: t.output_tokens, cacheRead: t.cached_input_tokens, cacheWrite: 0 };
}

/**
 * @returns {{verified: false, reason: string, transient?: true} | {verified: true, usage: object|null}}
 * `transient` marks an operational read failure (search or read error) the caller may retry,
 * as opposed to an identity refusal.
 */
export function resolveCodexSpecPassReview({
  childId,
  parentId = process.env.CODEX_THREAD_ID,
  agentPath,
  runPlanId = null, // plan 8815: set for a top-level `codex exec` review of this plan
  model,
  effort,
  sessionsDir = codexSessionsDir(),
  findRollout = rolloutForThread,
  readFile = readFileSync,
  warn = (msg) => console.error(msg),
} = {}) {
  if (!childId || !AGENT_ID_RX.test(String(childId)))
    return { verified: false, reason: `child id ${JSON.stringify(childId)} is not a thread id` };
  if (!runPlanId && !parentId)
    return { verified: false, reason: 'CODEX_THREAD_ID (the parent thread) is not set' };
  if (!runPlanId && !agentPath) return { verified: false, reason: 'no agent path given' };
  let found;
  try {
    found = findRollout(sessionsDir, childId);
  } catch (e) {
    return {
      verified: false,
      transient: true,
      reason: `cannot search ${sessionsDir}: ${e.message}`,
    };
  }
  if (!found)
    return { verified: false, reason: `no rollout for child ${childId} under ${sessionsDir}` };
  let records;
  let malformedBeforeEnd;
  let partialTail;
  try {
    ({ records, malformedBeforeEnd, partialTail } = codexRolloutRecords(
      readFile(found.path, 'utf8'),
    ));
  } catch (e) {
    return { verified: false, transient: true, reason: `cannot read ${found.path}: ${e.message}` };
  }
  // Review round 2: a malformed interior line could hide a turn_context or a turn marker, so the
  // identity cannot be judged over the gap. An unfinished append may start a new turn,
  // even if the previous turn has a valid completion record.
  if (malformedBeforeEnd > 0)
    return {
      verified: false,
      reason: `${malformedBeforeEnd} malformed rollout line(s) before the end of ${found.path}`,
    };
  if (partialTail)
    return { verified: false, transient: true, reason: 'last rollout line still being written' };
  const idWhy = runPlanId
    ? (codexRunBindingError(records, { runId: childId, planId: runPlanId }) ??
      codexTurnsError(records, { childId, model, effort }))
    : codexRolloutIdentity(records, { childId, parentId, agentPath, model, effort });
  if (idWhy) return { verified: false, reason: idWhy };
  const doneWhy = codexCompletion(records, childId);
  if (doneWhy) return { verified: false, reason: doneWhy };
  try {
    const u = codexLastUsage(records);
    return {
      verified: true,
      usage: {
        ...u,
        model,
        sessionId: runPlanId ? String(childId) : parentId,
        agentId: String(childId),
      },
    };
  } catch (e) {
    warn(
      `stamp-lib: WARN — Codex helper ${childId} usage unavailable (${e.message}) — recording specCost: null`,
    );
    return { verified: true, usage: null };
  }
}

// The `docs(plans): stamp <basename> <axis-specific text>` prefix every axis's own
// `commitSubject(ctx)` produces today. Stripped off when combining >1 axis (or an axis
// plus a move) into one subject, so the combined line names the plan basename once —
// falls back to the WHOLE string when an axis's subject doesn't match the expected
// shape (never silently drops information).
function stripCommitPrefix(subject, basename) {
  const escaped = basename.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const rx = new RegExp(`^docs\\(plans\\): stamp ${escaped} `);
  return rx.test(subject) ? subject.replace(rx, '') : subject;
}

// The combined commit subject for N axes + an optional move. A single axis with no move
// is BYTE-IDENTICAL to that axis's own commitSubject(ctx) — the plan's backward-
// compatibility contract for the pre-3973 single-axis call shape.
function buildCommitSubject(ctx, axes, move) {
  if (axes.length === 1 && !move) return axes[0].commitSubject(ctx);
  const parts = axes.map((axis) => stripCommitPrefix(axis.commitSubject(ctx), ctx.basename));
  if (move) {
    const renamedTo = ctx.newRel.split('/').pop();
    parts.push(
      `move ${ctx.status}/ → ${ctx.move.targetPath}/` +
        (renamedTo === ctx.basename ? '' : ` (renamed to ${renamedTo})`),
    );
  }
  return `docs(plans): stamp+move ${ctx.basename} — ${parts.join('; ')}`;
}

// The move's own body rewrite (T2): a waiting-*/ target gets the Blocked-by header (+
// unblock for waiting-operator/), exactly `rewriteBlockedByHeader`/`setUnblock` — the
// SAME authorities move-plan.mjs's own waiting-*/ branch calls. Any other supported
// target (today only `ready`) is a PROMOTION — `stampPromotedStatus`, the same authority
// move-plan.mjs's own promotion branch calls. Runs AFTER every axis's mutateBody, so it
// reads whatever `stage:`/frontmatter those axes just wrote (mirrors stamp-exec-model's
// own preflight, which projects its OWN stage flip before judging promotability).
//
// plan 4324: the result is then passed through syncBlockedByMirror — the same authority
// move-plan.mjs's own write uses — so a combined stamp+move INTO waiting-blocked/ carries the
// blockedBy/blockedReason frontmatter mirror of the Blocked-by line it just wrote, and a move OUT
// of it strips the mirror. `planRels` (a thunk over the tracked plan list) is read only when a
// mirror is actually written.
function applyLaneMoveBody(body, ctx, move, planRels = [], read = undefined) {
  const result = setStatus(body, {
    from: ctx.status,
    to: ctx.move.targetStatus,
    blockedBy: move.blockedBy,
    unblock: move.unblock,
    seedLane: true,
    date: new Date().toISOString().slice(0, 10),
    basename: ctx.newBasename,
    planRels,
    combined: true,
    tool: 'stamp-lib',
    rawTarget: move.target,
    spendCeilingUsd: () => readOperatorSpendCeilingUsd(ctx.mainDir),
  });
  const { content, unresolvedIds } = result;
  printOperatorExitSpendYes(result, { tool: 'stamp-lib' });
  // gpt-review dce66e: the same warning move-plan.mjs prints — never a silent bare link.
  if (unresolvedIds.length)
    console.error(
      `stamp-lib: WARNING — blockedBy names plan id(s) no tracked plan file resolves: ` +
        `${unresolvedIds.join(', ')} (unknown ids are left out of blockedBy; plan 4357).`,
    );
  // plan 6765: print-only, same lines move-plan prints for a waiting-blocked/ target.
  if (ctx.move.targetStatus === 'waiting-blocked') {
    try {
      for (const line of blockerSetNotes(content, {
        tool: 'stamp-lib',
        basename: ctx.newBasename,
        planRels,
        statusOf,
        read,
      }))
        console.error(line);
    } catch {
      /* print-only */
    }
  }
  return content;
}

// plan 4514: the board projection of this combined move — the SAME pure transform
// move-plan.mjs's boardSyncFor runs (repath, and a waiting lane's 🔄 ACTIVE → ⏸ PAUSED or
// mixed-row refusal), so the two move paths can never project a destination differently.
// null when there is no board file. plan 5400 Phase 2 step B: read from the tip `io` the stamp is
// computed on, with that tip's config (`cfg`).
function boardReconcileFor(io, cfg, ctx) {
  const board = io.read(cfg.paths.boardFile);
  if (board === null) return null;
  const options = {
    oldBasename: ctx.basename,
    newBasename: ctx.newBasename,
    target: ctx.move.targetPath,
    mode: boardModeFor(ctx.move.targetStatus),
  };
  return projectedBoardSync(io, board, options);
}

// The move-specific `[dry]` lines — the axis-specific lines (including the `git mv`/
// no-rename line, since ctx.oldRel/ctx.newRel already reflect the move's destination
// folder) come from each axis's own `dryPreview(ctx)`. Reads the board file for a true
// preview of the board reconcile (boardReconcileFor, the same transform) rather
// than guessing whether a row would change.
function moveDryPreview(ctx, move, io, cfg) {
  const lines = [];
  const targetStatus = ctx.move.targetStatus;
  if (WAITING_RX.test(targetStatus)) {
    lines.push(`[dry] rewrite body: set Blocked-by: "${move.blockedBy}"`);
    if (targetStatus === 'waiting-operator' && move.unblock !== undefined)
      lines.push(`[dry] rewrite body: set unblock: ${move.unblock}`);
    if (move.why) lines.push(`[dry] rewrite body: write "## ${WHY_HEADING}"`);
  } else {
    lines.push(
      `[dry] rewrite body: Status → promotion stamp (${targetStatus}/), drop stale Blocked-by`,
    );
  }
  // plan 4324: name the frontmatter mirror applyLaneMoveBody's real write applies.
  if (targetStatus === 'waiting-blocked')
    lines.push('[dry] frontmatter: set blockedBy/blockedReason mirror of the Blocked-by line');
  else lines.push('[dry] frontmatter: strip any blockedBy/blockedReason mirror');
  try {
    const synced = boardReconcileFor(io, cfg, ctx);
    if (synced?.refusal)
      lines.push(`[dry] board reconcile: the real run would REFUSE — ${synced.refusal}`);
    else if (synced?.changed)
      lines.push(
        `[dry] board reconcile: ${describeBoardSync(synced, `${ctx.move.targetPath}/${ctx.newRel.split('/').pop()}`)}`,
      );
  } catch (e) {
    lines.push(`[dry] board reconcile: could not preview (${e.message})`);
  }
  return lines;
}

// plan 5400 Phase 2 step B: the stamp is computed from the origin/master tip (a tree reader, no
// checkout) and published as ONE coordWrite commit. The commit subject names the plan as it
// sits on the tip, and a publish takes its message before `mutate` runs, so — exactly like
// move-plan — the write runs in two passes over one computation: a READ pass (a coordWrite
// whose `mutate` returns `{}`, a fetch and never a push) runs every gate and preflight ONCE and
// builds the change map + subject (`--dry` stops there); the WRITE pass publishes that map under
// that subject, reusing pass 1's result on the same tip and recomputing on a newer one. A
// recompute whose subject differs re-runs the write pass under the new subject.
const SUBJECT_MOVED = 'STAMP_SUBJECT_MOVED';
const SUBJECT_TRIES = 4;

// A tracked path read through an io; absent is an ENOENT-shaped throw like the old checkout read.
function readRequired(io, rel) {
  const content = io.read(rel);
  if (content === null) {
    const e = new Error(`ENOENT: no such file or directory, '${rel}'`);
    e.code = 'ENOENT';
    throw e;
  }
  return content;
}

async function stampImpl({ mainDir, idOrName, dry, axes, move }) {
  const toolLabel = axes.map((a) => a.tool).join('+');
  // plan 6032: the lane-door judge, as move-plan runs it — one memo per invocation, the model
  // called at most once (the read pass) and frozen before the publishing pass. The combined form
  // has no --operator-park: a park the judge refuses goes through move-plan.
  let judgeMemo = null;

  // The producer: resolve the plan on the tip `io` (re-derived fresh whenever the tip moves).
  const produce = (io) => {
    const oldRel = resolvePlanRel(lsPlans(io), idOrName);
    const basename = oldRel.split('/').pop();
    const status = statusOf(oldRel);
    // Fail BEFORE anything is built (plan-486 discipline): a disallowed status is refused
    // before any axis runs.
    assertStampableStatus(status, basename, toolLabel);
    const newBasename = basename;
    // plan 3973 (T2): fold a lane move into the SAME rename/commit — the destination
    // folder becomes the move's target instead of the axis's origin status.
    let moveCtx = null;
    if (move) {
      const parsed = parseMoveTarget(move.target);
      if (parsed.category)
        throw Object.assign(
          new Error(
            `${toolLabel}: --move does not support a category suffix ("${move.target}") — ` +
              'pass a bare status.',
          ),
          { fatal: true },
        );
      assertCombinedMoveTarget(toolLabel, move.target, parsed.status);
      moveCtx = { targetStatus: parsed.status, targetPath: parsed.path };
    }
    const destStatus = moveCtx ? moveCtx.targetPath : status;
    const newRel = `${PLANS_PREFIX}${destStatus}/${newBasename}`;
    return {
      oldRel,
      newRel,
      basename,
      newBasename,
      status,
      renamed: newRel !== oldRel,
      move: moveCtx,
      // The publishing repository is available to axis callbacks.
      mainDir,
    };
  };

  // The consumer: the --dry preview, or the change map + subject for this stamp on the tip `io`.
  // Never writes anything itself.
  const consume = (io, cfg, ctx) => {
    const { oldRel, newRel, renamed } = ctx;
    const msg = buildCommitSubject(ctx, axes, move);
    const oldBody = readRequired(io, oldRel);
    let projected = oldBody;

    // Axes with a `preflight` (plan 2151's `.claude/` gate) or a `move` (T2's own lane-entry
    // gates) are judged on the tip's body ahead of the --dry branch, so a dry run is gated
    // identically to a real one.
    const needsPreflight = axes.some((a) => a.preflight) || Boolean(move);
    if (needsPreflight) {
      const body = oldBody;
      for (const axis of axes) if (axis.preflight) axis.preflight(body, ctx);
      if (move) {
        // Judge the body AS IT WILL BE WRITTEN — every axis's own mutateBody projected
        // first (mirrors stamp-exec-model's own --spec-review preflight), so a plan
        // stamped `stage: specced`/`specReview:` in THIS SAME call is judged promotable
        // against the value it is about to carry, not the one it arrived with.
        for (const axis of axes) projected = axis.mutateBody(projected, ctx);
        if (move.why) projected = writeWhySection(projected, move.why); // plan 8627
        const targetStatus = ctx.move.targetStatus;
        // plan 5728: the SAME lane-entry list move-plan runs (plan-record.mjs
        // admissionBlockers) — before this, this preflight replayed a hand-picked subset and
        // skipped the Blocked-by axis tag, the spend hold and the four grill-shape gates, so a
        // combined stamp+move could admit a plan the standalone move refuses. The
        // names-a-plan gate is held back to run after the claim-holder guard below, so a
        // foreign-claimed plan still reports that refusal first.
        const admission = {
          basename: ctx.newBasename,
          from: ctx.status,
          to: targetStatus,
          blockedBy: move.blockedBy,
          unblock: move.unblock,
          evidenceGated: cfg.planCategories.evidenceGated,
          requireEpicKey: cfg.requireEpicKey === true,
          requireWhySection: cfg.requireWhySection === true,
          label: toolLabel,
          spendCeilingUsd: () => readOperatorSpendCeilingUsd(mainDir),
          previousParks: () => previousOperatorLaneParks(mainDir, ctx.oldRel, { rev: io.sha }),
          operatorLaneVerdict: (judgeMemo ??= makeLaneVerdictMemo({
            runner: judgeRunnerFromEnv(cfg.operatorLaneJudge),
            model: cfg.operatorLaneJudge?.model ?? null,
            rules: cfg.operatorLaneJudge?.rules,
          })),
          operatorLaneJudgeMode: cfg.operatorLaneJudge?.mode ?? 'off',
        };
        throwFirstBlocker(admissionBlockers(projected, admission));
        // plan 3973 review fix (finding 330895/0b905d): the SAME claim-holder guard
        // move-plan.mjs runs (plan 2082) before ANY move — a plan whose claim ref is
        // held by ANOTHER session must refuse here too, or a combined stamp+move can
        // re-file a plan out from under its holder. Re-read on every computation (a newer
        // tip recomputes), never latched.
        //
        // Round-2 review fix (R1/R2 — findings e5c145/c6fc99/8f28cd): the READ half is
        // the shared readClaimHolderStatus (move-plan.mjs), never a re-rolled copy.
        // Round-3 review fix (finding e91eef): the REFUSAL message is built by that
        // same module's claimHolderError, parameterized for this combined form (never
        // branded "move-plan:", never pointing at a --force flag this tool doesn't have)
        // instead of a second hand-duplicated copy — see combinedMoveGuidance above.
        const {
          claimsId,
          status: claimStatus,
          readFailed,
        } = readClaimHolderStatus(mainDir, ctx.basename, {
          selfId: coordinationSessionId(),
          warn: (e, id) =>
            console.error(
              `${toolLabel}: WARN — claim-holder read failed for ${claimRef(id)} ` +
                `(${(e.message || '').slice(0, 200)}); proceeding unguarded.`,
            ),
        });
        if (claimsId && !readFailed) {
          const err = claimHolderError(claimStatus, {
            tool: toolLabel,
            basename: ctx.basename,
            hasForceOverride: false,
            guidance: combinedMoveGuidance(claimStatus.planId, ctx.move.targetStatus),
            selfIdKnown: Boolean(coordinationSessionId()),
          });
          if (err) throw Object.assign(new Error(err), { fatal: true });
        }
        // plan 4357: a waiting-blocked/ park must name a real blocking plan (same gate as
        // move-plan). After the claim-holder guard so a foreign-claimed plan still reports
        // that refusal first.
        const namesPlan = blockedByNamesPlanBlocker(readPlanRecord(projected, admission), {
          to: targetStatus,
          blockedBy: move.blockedBy,
          planRels: lsPlans(io),
        });
        throwFirstBlocker(namesPlan ? [namesPlan] : []);
      }
    }

    if (dry) {
      for (const axis of axes) for (const line of axis.dryPreview(ctx)) console.log(line);
      if (move) {
        for (const line of moveDryPreview(ctx, move, io, cfg)) console.log(line);
        printOperatorExitSpendYes(
          stampOperatorExitSpendYes(projected, {
            from: ctx.status,
            to: ctx.move.targetStatus,
            date: new Date().toISOString().slice(0, 10),
            spendCeilingUsd: () => readOperatorSpendCeilingUsd(mainDir),
          }),
          { tool: 'stamp-lib', dry },
        );
      }
      console.log(`[dry] commit: ${msg}`);
      console.log(`[dry] git push origin master`);
      return { result: { ...ctx, dry: true } };
    }

    // plan 4514: refuse a waiting move over a mixed-plan 🔄 ACTIVE board row before anything
    // is built (move-plan.mjs's producer runs the same check).
    if (move) {
      const boardCheck = boardReconcileFor(io, cfg, ctx);
      if (boardCheck?.refusal)
        throw Object.assign(new Error(`${toolLabel}: refusing the move — ${boardCheck.refusal}`), {
          fatal: true,
        });
    }

    // The change map: a rename is a delete plus a create; everything rides ONE commit. Nothing
    // touches a working tree, so there is nothing to snapshot or roll back.
    let body = oldBody;
    for (const axis of axes) body = axis.mutateBody(body, ctx);
    if (move?.why) body = writeWhySection(body, move.why); // plan 8627
    const moved = renamed ? { [oldRel]: null, [newRel]: '' } : {};
    if (move)
      body = applyLaneMoveBody(
        body,
        ctx,
        move,
        () => lsPlans(overlayIo(io, moved)),
        (p) => overlayIo(io, moved).read(p),
      );
    if (move && JUDGED_LANES.includes(ctx.move.targetStatus) && judgeMemo?.last)
      body = stampVerdict(body, judgeMemo.last, { mode: cfg.operatorLaneJudge?.mode });
    const changes = renamed ? { [oldRel]: null, [newRel]: body } : { [newRel]: body };
    // Resolved only when a move is in play — a bare axis stamp never touches the board file.
    const boardRel = move ? cfg.paths.boardFile : null;
    if (move && boardRel) {
      // Board-row path sync (plan 2082's invariant, reused here): a moved plan must
      // never strand a board row pointing at its OLD subfolder/basename.
      const synced = boardReconcileFor(io, cfg, ctx);
      if (synced?.refusal)
        throw Object.assign(new Error(`${toolLabel}: refusing the move — ${synced.refusal}`), {
          fatal: true,
        });
      if (synced?.changed) {
        changes[boardRel] = synced.content;
        console.log(
          `${toolLabel}: board reconcile (${boardRel}) — ${describeBoardSync(synced, `${ctx.move.targetPath}/`)}`,
        );
      }
    }
    if (move && boardRel) {
      // Same invariant gate move-plan.mjs runs against its own post-mutation tree
      // (plan 2378) — judged here identically, so a combined stamp+move can never
      // leave a board/plan-state contradiction move-plan alone would have caught.
      assertBoardInvariants(validationPlanIo(io, changes), [newRel], { tool: toolLabel });
    }
    return { result: ctx, changes, subject: msg, body, previousBody: oldBody };
  };

  // Pass 1 (the read pass): compute on the fresh tip; `{}` publishes nothing. `--dry` ends here.
  const computeOn = (reader) => {
    const io = reader.io ?? ioFromReader(reader);
    const cfg = io.config();
    return { tip: reader.sha, ...consume(io, cfg, produce(io)) };
  };
  let computed;
  coordWrite(mainDir, {
    tool: toolLabel,
    message: `docs(plans): ${toolLabel} read pass (publishes nothing)`,
    mutate: (reader) => {
      computed = computeOn(reader);
      return {};
    },
  });
  judgeMemo?.freeze();
  // plan 8627: the judge may find the other operator lane fits better; a note, never a refusal.
  const printLaneNote = () => {
    const note = judgeMemo?.last ? laneNote(judgeMemo.last) : null;
    if (note) console.log(note);
  };
  if (dry) {
    printLaneNote();
    return computed.result;
  }

  // Pass 2: publish pass 1's change map under its subject; a newer tip recomputes.
  let published;
  for (let pass = 1; ; pass++) {
    const subject = computed.subject;
    try {
      published = coordWrite(mainDir, {
        tool: toolLabel,
        message: subject,
        mutate: (reader) => {
          if (reader.sha !== computed.tip) computed = computeOn(reader);
          if (computed.subject !== subject) {
            throw Object.assign(
              new Error(`${toolLabel}: commit subject is now "${computed.subject}"`),
              { code: SUBJECT_MOVED },
            );
          }
          return computed.changes;
        },
      });
      break;
    } catch (e) {
      if (e?.code !== SUBJECT_MOVED || pass >= SUBJECT_TRIES) throw e;
    }
  }
  printLaneNote();
  // plan 4249 (infra-debt stamp-exec-model-reports-pushed-after-lost-nonff-retry): coordWrite
  // proved origin carries the commit; also prove the plan file at that commit IS the body this
  // stamp computed, before reporting "pushed" (a no-op publish lands nothing new: the tip
  // already carries exactly this body, which the same read confirms).
  const ctx = computed.result;
  const stampSha = published.sha;
  const stored =
    published.source === 'plans'
      ? readPlanSnapshot(mainDir, {
          plansSha: stampSha,
          policyRef: published.policySha,
          fetch: false,
        })
      : readPlanSnapshot(mainDir, { historicalRef: stampSha, fetch: false });
  const committedBody = stored.io.read(ctx.newRel);
  if (committedBody === null)
    throw new Error(`${toolLabel}: published plan missing at ${ctx.newRel}`);
  // Mirror the writer using the raw body read before publication.
  const expectedBody =
    published.source === 'plans'
      ? storedRecordText({
          previousText: computed.previousBody,
          content: computed.body,
          path: ctx.newRel,
          phase2Complete: stored.manifest.phase2Complete,
          plansRoot: stored.manifest.plansRoot,
          archiveLane: stored.io.config().lanes.archive,
          lanes: stored.io.config().lanes,
        })
      : formatContents(mainDir, {
          tree: stampSha,
          contents: { [ctx.newRel]: computed.body },
        })[ctx.newRel];
  if (committedBody.replace(/\r\n/g, '\n') !== expectedBody.replace(/\r\n/g, '\n'))
    throw new Error(
      `${toolLabel}: stamp ${stampSha} at ${ctx.newRel} differs from the written body`,
    );
  // Once master carries the plan-file commit it is the durable truth: a dependent postPush ref
  // mutation (plan 3919) runs after it and its failure surfaces unchanged — nothing is rolled
  // back and nothing is retried.
  // plan 5741 task 4: a combined move into a waiting lane pauses an ACTIVE plan claim (move-plan
  // does the same after its own publish). Best effort: the stamp+move already published.
  if (move && boardModeFor(ctx.move.targetStatus) === 'waiting') {
    try {
      pauseClaimIfActive(mainDir, planIdOf(ctx.basename));
    } catch (e) {
      console.error(`${toolLabel}: could not mark the plan's claim PAUSED: ${e.message}`);
    }
  }
  const pushedResult = { ...ctx, pushed: true, stampSha };
  for (const axis of axes) if (axis.postPush) axis.postPush(ctx, pushedResult);
  return pushedResult;
}

// The public entrypoint: run the stamp from the resolved main checkout's repo (plan 5400 Phase 2
// step B: no coord-checkout shadow, no coord-write lock — the stamp is a pure-blob publish that
// never touches a working tree). Callers validate their own argv (usage errors exit 2 before any
// git work) and print their own summary from the returned ctx.
//
// plan 3973 (T2): accepts a MULTI-axis form — `opts.axes = [{ tool, preflight,
// postPush, mutateBody, commitSubject, dryPreview, regenIndex, healLabel }, …]` — applied
// to the same plan inside ONE commit, plus an optional `opts.move = { target, blockedBy,
// unblock, why }` (plan 8627: `why` = the three lines of "## Why this waits for you") that folds a lane move (ready/waiting-*) into that same commit (see stampImpl's
// `move` handling above). `opts.idOrName`/`opts.dry` stay top-level regardless of shape.
// (`regenIndex` and `healLabel` are accepted for compatibility and unused: plan lists render
// on read, and there is no post-push heal commit.)
//
// BACKWARD COMPATIBLE: the pre-3973 single-axis call shape — `opts` itself carrying `tool`/
// `preflight`/… alongside `idOrName`/`dry` — keeps working UNCHANGED. Internally
// it becomes `axes: [opts]`; with no `move`, stampImpl's combined-subject builder is
// byte-identical to that one axis's own `commitSubject(ctx)` (see buildCommitSubject above),
// so every existing caller (stamp-cloud-exec.mjs, stamp-evidence.mjs, plan-adopt-branch.mjs,
// stamp-exec-model.mjs's own non-`--move` invocations) is unaffected.
export async function stampFrontmatterAxis(opts) {
  const mainDir = resolveMain();
  const axes = opts.axes ?? [opts];
  const { idOrName, dry, move } = opts;
  return await stampImpl({ mainDir, idOrName, dry, axes, move });
}
