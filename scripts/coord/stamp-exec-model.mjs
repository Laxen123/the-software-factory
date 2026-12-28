#!/usr/bin/env node
// scripts/stamp-exec-model.mjs  (plan 1292, work item 4a/4c)
//
// Stamp execModel frontmatter only; legacy marked names remain unchanged (plan 5395).
//
// Usage:
//   node scripts/stamp-exec-model.mjs <id|basename> <claude|sol> \
//        [--spec-review <sha|exempt-mechanical> [--cost-agent <agentId>] [--lock-run <run>]] [--dry]
//   A native Codex spec-pass helper (plan 6822) replaces --cost-agent with
//        --provenance "gpt-6.3-astra/xhigh" --codex-child <thread id> --codex-agent-path <path>
//   A Codex review started from Claude with `codex exec` (plan 8815) uses
//        --provenance "gpt-6.3-astra/xhigh" --codex-run <thread id>
//   e.g.  node scripts/stamp-exec-model.mjs 1209 claude
//         node scripts/stamp-exec-model.mjs 1209-FABLE-Other-foo.md claude
//         node scripts/stamp-exec-model.mjs 1298 claude --spec-review a1b2c3d
//         node scripts/stamp-exec-model.mjs 3341 sol
//
// The shared stamp spine handles commit, push, rollback and optional status moves.

import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
// parseFlags comes from the ADOPTED module, NOT coord-git: this file is byte-synced to
// siblings whose coord-git.mjs is a slim local shim without it (plan 1777).
import { parseFlags } from './parse-flags.mjs';
import {
  upsertFrontmatterKey,
  cloudExecUnstampedWarning,
  DRAFTS_FOLDER,
  PENDING_APPROVAL_FOLDER,
} from './build-index-lib.mjs';
import {
  stampFrontmatterAxis,
  resolveSpecPassCost,
  resolveCodexSpecPassReview,
  specCostFrontmatterValue,
} from './stamp-lib.mjs';
// plan 3973 (T2): the combined `--cloud-exec`/`--env` form reuses stamp-cloud-exec.mjs's
// OWN axis-building/validation core rather than re-deriving the gated-path/browser-
// downgrade/trueOnly/false-requires-reason rules a second time — see that module's header
// comment on buildCloudExecAxis for the exact contract (throws a plain Error on any
// validation failure, with the same message text stamp-cloud-exec.mjs's own CLI prints).
import { buildCloudExecAxis } from './stamp-cloud-exec.mjs';
// plan 3973 (T2): the `--move` companion's argv-shape check. stamp-lib.mjs's own header
// comment is explicit that this is the CALLER's job (a pure argv validation, not a
// body-dependent gate) — mirroring move-plan.mjs's own mainImpl, which runs it before
// resolveMain() even.
import { assertBlockedByOk } from './move-plan.mjs';
import { JUDGED_LANES } from './operator-lane-judge.mjs';
import { WHY_LINES, whyFlagsError, whyFromFlags } from './plan-body-state.mjs';
import { KNOWN_EXEC_LANES } from './exec-model-default-lib.mjs';
import { assertStampableStatus } from './exec-model-stamp.mjs';
import { planIdOf } from './claim-plan-lib.mjs';
// plan 6927, per plan since plan 7009: the --spec-review backstop reads the stamped plan's own
// spec-pass lock (read-only) and resolves this run's id the way the lock CLI does.
import { planLockView, resolveRunId } from './spec-sweep-lock.mjs';
import { resolveMain } from './coord-git.mjs';
// plan 2892: the --spec-review stamp validates the whole promotable state BEFORE writing,
// and completes the one part of it a stamp is the authority for (the Status token). Both
// live in the shared lib so this tool, board-write-gate and the movers can never disagree
// about what "promotable" means — see that module's header for the deadlock class.
import {
  completeSpeccedStatusProse,
  findPromotionBlockers,
  promotionBlockerMessage,
} from './plan-promotable-lib.mjs';

export function formatStampSuccessLine(result) {
  return ` — committed + pushed${result.stampSha ? ` ${result.stampSha.slice(0, 11)}` : ''}`;
}

export { assertStampableStatus };

// plan 7009 (Design 5): what a --spec-review stamp does with the stamped plan's spec-pass lock,
// as one small decision so the message text lives in one place. `view` is planLockView's answer
// for the plan, or null when the read failed; `run` is this stamp's run id (`--lock-run`, else the
// coordination session id; null when neither resolves). Returns `{ refuse }`, `{ warn }` or null.
// It refuses when the plan's lock is live and not provably this run's, or stale and this run's
// own (its lease lapsed); a free lock, or another run's stale one, stamps with a warning, because
// unlocked stampers (board-pass Phase 2, grill-lane, a minting session) must keep working.
export function specSweepLockStance(view, { planId, run } = {}) {
  if (!view) return { warn: "could not read this plan's spec lock; stamped unguarded" };
  // Review 7009 db7a4f: THIS run's own lock lapsed, so another pass may take the plan and stamp
  // it too. Another run's stale lock stays as free (Design 5).
  if (view.state === 'stale' && run && view.run === run) {
    return {
      refuse:
        `plan ${planId ?? '?'}'s spec lock, held by this run (${run}), lapsed. Nothing stamped; ` +
        `run node scripts/spec-sweep-lock.mjs acquire --plans ${planId ?? '<id>'} --run ${run} ` +
        'and stamp again once it answers taken or reacquired.',
    };
  }
  if (view.state !== 'live') {
    return {
      warn:
        "no pass holds this plan's spec lock; a spec pass takes it before it reads " +
        `(node scripts/spec-sweep-lock.mjs acquire --plans ${planId ?? '<id>'})`,
    };
  }
  if (run && view.run === run) return null;
  const who = `run ${view.run ?? '?'} (${view.account ?? 'unknown'}, started ${view.started ?? '?'})`;
  return {
    refuse:
      `plan ${planId ?? '?'}'s spec lock is held by ${who}` +
      (run
        ? `, not by this run (${run})`
        : ', and this stamp names no run (pass --lock-run <run>)') +
      ". Nothing stamped; the plan stays a stub. If the lock is your own pass's, pass its run with " +
      "--lock-run <run>; otherwise take that pass's verdict from origin/master once it appears.",
  };
}

// plan 3341: `sol` is a third executor lane — Opus-orchestrated, codex-transport-backed
// (claim-plan-lib.mjs's EXEC_LANE_TABLE carries the full shape). Per an explicit operator
// ruling recorded in the plan body, adding it here does NOT grow a SEED-WRITE banner check:
// a 🟥 SEED-WRITE plan is `sol`-taggable exactly like a 🟩 one, same as `claude`.
//
export const VALID_EXEC_MODELS = [...KNOWN_EXEC_LANES];

// The effort half of a `--provenance <model>/<effort>` value (plan 3004). The model half is
// deliberately free-form (model names churn; a new one must not wedge the stamp), but effort
// is a closed harness enum — a typo'd tier recorded with true-value confidence is exactly the
// inferred-wrong-value dishonesty the self-declared flag exists to avoid, so it IS validated.
export const VALID_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/**
 * The `stage: specced` half of a `--spec-review` stamp (plan 2892): flip the stamp AND
 * complete the `**Status:**` prose the stamp itself invalidates.
 *
 * ONE function, called from BOTH the preflight (which judges the projected body) and
 * `mutateBody` (which writes it), so "what the gate was shown" and "what the stamp wrote"
 * are the same transform by construction. Two expressions of it would reproduce, one
 * function apart, the exact stamp-vs-checker divergence this plan closes.
 */
// plan 5896 S3: `move` is the stamp ctx's move (`ctx.move`); its `targetStatus` is the folder
// judged when present (`ctx.move?.targetStatus ?? ctx.status`).
export function specSpeccedBody(content, { status = PENDING_APPROVAL_FOLDER, move = null } = {}) {
  return completeSpeccedStatusProse(upsertFrontmatterKey(content, 'stage', 'specced'), {
    status,
    move,
  });
}

const USAGE =
  'usage: stamp-exec-model.mjs <id|basename> <claude|sol> ' +
  '[--spec-review <sha|exempt-mechanical> [--provenance "<model>/<effort>"] ' +
  '[--cost-agent <agentId> | --codex-child <threadId> --codex-agent-path <path> | --codex-run <threadId>]] ' +
  '[--cloud-exec true|false [--env trusted|full|webkit|browser] [--reason "..."] [--rubric <list>] ' +
  '[--claude-dir-ok "<why>"] [--husky-ok "<why>"]] ' +
  '[--move ready|<waiting-state> [--blocked-by "<text>"] [--unblock <manual|decision>] ' +
  '[--why-yours "<text>" --why-you-do "<text>" --why-then "<text>"]] [--dry]';

// The shared grammar also backs the legacy argvUsageError export below.
const CLI_SPEC = {
  label: 'stamp-exec-model',
  value: [
    'spec-review',
    'provenance',
    // plan 6486 (S1): the spec-pass helper whose transcript holds this plan's cost.
    'cost-agent',
    // plan 6822: a native Codex helper's thread id and the agent path its spawn returned.
    'codex-child',
    'codex-agent-path',
    // plan 8815: the thread id of a top-level `codex exec` review started from Claude.
    'codex-run',
    'cloud-exec',
    'env',
    'reason',
    // plan 6197 S2: forwarded to the folded cloud axis the same way --reason is.
    'rubric',
    'move',
    'blocked-by',
    'unblock',
    // plan 8627: the three lines of a park for the operator (all three or none).
    ...WHY_LINES.map((line) => line.flag),
    // plan 5896 S4: stamp-cloud-exec's gated-path waivers, forwarded to the folded cloud axis.
    'claude-dir-ok',
    'husky-ok',
    // plan 7009 S2: the spec-lock run this stamp belongs to, when it is not the session id.
    'lock-run',
  ],
  boolean: ['dry'],
  strict: {
    positionals: { min: 2, max: 2, choices: { 1: VALID_EXEC_MODELS } },
    requireValues: true,
    refuseFlagValues: true,
    requires: {
      provenance: 'spec-review',
      'cost-agent': 'spec-review',
      'codex-child': ['spec-review', 'provenance', 'codex-agent-path'],
      'codex-agent-path': 'codex-child',
      'codex-run': ['spec-review', 'provenance'],
      env: 'cloud-exec',
      reason: 'cloud-exec',
      rubric: 'cloud-exec',
      'blocked-by': 'move',
      unblock: 'move',
      ...Object.fromEntries(WHY_LINES.map((line) => [line.flag, 'move'])),
      'claude-dir-ok': 'cloud-exec',
      'husky-ok': 'cloud-exec',
      'lock-run': 'spec-review',
    },
    domains: {
      provenance: { pattern: /^[A-Za-z0-9._-]+\/(low|medium|high|xhigh|max)$/ },
      'cost-agent': { pattern: /^[A-Za-z0-9_-]+$/ },
      'codex-child': { pattern: /^[A-Za-z0-9_-]+$/ },
      'codex-run': { pattern: /^[A-Za-z0-9_-]+$/ },
      'codex-agent-path': { pattern: /^\/[A-Za-z0-9_./-]+$/ },
      // review round 1: one token, never a value that could carry a line into frontmatter.
      'spec-review': { pattern: /^\S+$/ },
    },
    // plan 6822: the provider is chosen explicitly, one helper kind per stamp.
    exclusive: [['cost-agent', 'codex-child', 'codex-run']],
    usage: USAGE.replace(/^usage: /, ''),
  },
};

// Compatibility surface used by the topic tests. Grammar is owned solely by CLI_SPEC.
export function argvUsageError({
  positionals,
  specReview,
  provenance,
  cloudExec,
  cloudEnv,
  moveTarget,
  blockedBy,
  unblock,
  cloudReason,
}) {
  const argv = [...positionals];
  for (const [name, value] of Object.entries({
    'spec-review': specReview,
    provenance,
    'cloud-exec': cloudExec,
    env: cloudEnv,
    move: moveTarget,
    'blocked-by': blockedBy,
    unblock,
    reason: cloudReason,
  })) {
    if (value !== undefined) argv.push(`--${name}`, value);
  }
  try {
    parseFlags(argv, CLI_SPEC);
  } catch (e) {
    // Preserve the legacy helper's diagnostic substrings for existing callers; the
    // parser still owns every refusal and the CLI prints its shared error unchanged.
    return e.message
      .replace(/expected at least 2 positional arguments/, 'usage: expected two operands')
      .replace(/^stamp-exec-model: usage:/, 'usage:')
      .replace(/expected at most 2 positional arguments/, 'unexpected extra argument(s)')
      .replace(/(--[\w-]+) was given the flag-shaped value/, '$1 got the flag')
      .replace(
        /flag --provenance requires --spec-review/,
        '--provenance only makes sense together with --spec-review',
      )
      .replace(
        /flag --env requires --cloud-exec/,
        '--env only makes sense together with --cloud-exec',
      )
      .replace(
        /flag --reason requires --cloud-exec/,
        '--reason only makes sense together with --cloud-exec false',
      )
      .replace(
        /flag --(?:blocked-by|unblock) requires --move/,
        '--blocked-by/--unblock only make sense together with --move',
      )
      .replace(
        /invalid --provenance/,
        'expected "<model>/<effort>"; effort not one of low|medium|high|xhigh|max:',
      );
  }
  // Value-dependent condition: strict requires groups cannot express this sentinel.
  if (provenance !== undefined && specReview === 'exempt-mechanical')
    return 'stamp-exec-model: --provenance cannot accompany --spec-review exempt-mechanical — exempt-mechanical means NO spec-pass judgment happened.';
  return null;
}

async function mainCore() {
  // plan 1777: the shared spec'd parser (coord-git parseFlags, plan 1769) replaces the
  // value-only parseArgs + its `--dry` argv pre-strip — `--dry` is a real boolean now,
  // position-independent, and an unknown flag (`--spec-reviw`) throws instead of being
  // silently swallowed as data.
  let parsed;
  try {
    parsed = parseFlags(process.argv.slice(2), CLI_SPEC);
  } catch (e) {
    // requireValues THROWS, and it throws before this function's own `return 2` paths — so
    // without this catch a malformed flag would exit 1 through the top-level rejection
    // handler instead of 2, reclassifying a usage refusal as an operational failure that
    // automation may retry (review round 3, CONFIRMED). Every malformed invocation exits 2.
    console.error(e.message);
    return 2;
  }
  const { positionals, flags } = parsed;
  const dry = flags.dry === true;
  const [idOrName, targetArg] = positionals;
  let target = targetArg;
  // Plan 4195 (ledger :1066): normalize the `exempt-mechanical` literal case-insensitively,
  // once, here — every downstream `specReview === 'exempt-mechanical'` comparison in this
  // file then just works. A sha value is left exactly as typed (never lowercased) — sha
  // case can be meaningful and is stored verbatim.
  const specReviewRaw = flags['spec-review'];
  const specReview =
    typeof specReviewRaw === 'string' && specReviewRaw.toLowerCase() === 'exempt-mechanical'
      ? 'exempt-mechanical'
      : specReviewRaw;
  const provenance = flags.provenance;
  const costAgent = flags['cost-agent'];
  const codexChild = flags['codex-child'];
  const codexRun = flags['codex-run'];
  // plan 3973 (T2): the combined form's own flags — undefined when not given, same
  // "absent means don't touch this axis" contract every other optional flag here uses.
  const cloudExec = flags['cloud-exec'];
  const cloudEnv = flags.env;
  const cloudReason = flags.reason;
  const moveTarget = flags.move;
  let blockedBy = flags['blocked-by'];
  const unblock = flags.unblock;

  // A review exemption has no model/effort judgment to attribute. This value-dependent
  // condition is not expressible by strict's presence-only requires groups.
  if (provenance !== undefined && specReview === 'exempt-mechanical') {
    console.error(
      'stamp-exec-model: --provenance cannot accompany --spec-review exempt-mechanical',
    );
    return 2;
  }
  // plan 6486: a helper's cost belongs to a real spec-pass judgment, never exempt-mechanical.
  if (costAgent !== undefined && specReview === 'exempt-mechanical') {
    console.error(
      'stamp-exec-model: --cost-agent cannot accompany --spec-review exempt-mechanical',
    );
    return 2;
  }
  // plan 3973 (T2): build the cloud-exec axis (if `--cloud-exec` was given) BEFORE
  // entering stampFrontmatterAxis — same "validate before any coord lock" discipline the
  // rest of this file already follows. Reuses stamp-cloud-exec.mjs's own validation
  // verbatim, including the gated-path waivers (--claude-dir-ok / --husky-ok, plan 5896 S4);
  // --repos stays on the standalone tool.
  let cloudAxis = null;
  let cloudDescribe = null;
  if (cloudExec !== undefined) {
    try {
      // plan 5896 S4: the gated-path waivers pass straight through; buildCloudExecAxis owns
      // their semantics (true-only, justification required, recorded as a body banner).
      const overrideFlags = {};
      for (const name of ['claude-dir-ok', 'husky-ok'])
        if (flags[name] !== undefined) overrideFlags[name] = flags[name];
      const built = buildCloudExecAxis(cloudExec, {
        env: cloudEnv,
        reason: cloudReason,
        rubric: flags.rubric,
        overrideFlags,
      });
      cloudAxis = built.axis;
      cloudDescribe = built.describe;
    } catch (e) {
      console.error(e.message);
      return 2;
    }
  }

  // plan 3973 (T2): the --move companion. assertBlockedByOk is the pure argv-shape check
  // stamp-lib.mjs's header names as the CALLER's job (mirrors move-plan.mjs's own
  // mainImpl, which runs it before resolveMain() even) — a waiting-*/ target with no
  // --blocked-by refuses HERE, before any coord lock, rather than deep inside stampImpl.
  let move;
  if (moveTarget !== undefined) {
    // plan 6032 D3: no waiting-grill/ default reason any more — a park states its question.
    try {
      assertBlockedByOk(moveTarget, blockedBy);
    } catch (e) {
      console.error(e.message);
      return 2;
    }
    const whyError = whyFlagsError(flags, {
      label: 'stamp-exec-model',
      applies: JUDGED_LANES.includes(moveTarget.split('/')[0]),
    });
    if (whyError) {
      console.error(whyError);
      return 2;
    }
    move = { target: moveTarget, blockedBy, unblock, why: whyFromFlags(flags) };
  }

  // Plan 2973: captured inside `mutateBody` below (the incoming, pre-mutation body is what
  // matters — we're asking "did the SESSION stamp cloudExec before reaching here", not "does
  // this tool's own execModel write happen to touch it"). `mutateBody` is only called on a
  // REAL run, never on `--dry` (stampFrontmatterAxis's dry branch never reaches it) — so a
  // `--dry` invocation leaves this null and emits nothing below. That is correct and intended:
  // a dry run stamps nothing, so warning about a stamp gap it hasn't caused yet would be noise.
  //
  // Plan 4195: when `cloudAxis` is set (this same invocation also passed `--cloud-exec`), the
  // cloud axis ALWAYS writes a validated `cloudExec:` key in its own mutateBody (axes[1], runs
  // AFTER this one) — so judging the pre-cloud-axis body here would always be a false positive
  // in that combined form. The guard at the assignment below stays null in that case.
  let cloudExecWarn = null;
  // Plan 3609 (E1/E2): the session's cumulative transcript cost, resolved ONCE per invocation
  // — not inside mutateBody, which withRetry can call more than once on a non-ff race. Resolving
  // it there would (a) risk more than the ONE warn line E1 promises on a failed resolution, and
  // (b) let the recorded value drift between retries of what is logically the same stamp. A
  // session's spend only grows monotonically anyway, so "once, up front" is also the more
  // representative reading, not merely the simpler one.
  //
  // Scoped to a REAL spec-pass exactly like specReviewBy below: never a plain execModel-only
  // stamp (no --spec-review at all — nothing to cost), never `exempt-mechanical` (E4(a): no
  // judgment pass happened, so there is no spec-pass cost to attribute — mirrors why that path
  // gets no specReviewBy either).
  //
  // Plan 6822: with --codex-child the helper is a native Codex child. Its identity (thread id,
  // parent thread, agent path, model/effort from --provenance) is verified against its own
  // rollout BEFORE anything is written; an unverified review is incomplete, so nothing is
  // stamped and the plan stays a stub. Its usage never falls back to the Claude resolver.
  let specCostLiteral = null;
  if (specReview && specReview !== 'exempt-mechanical') {
    // Review round 1: a Codex review is never stamped without its child. A GPT provenance needs
    // --codex-child; a pass whose helper could not start leaves the plan a stub instead.
    if (codexChild === undefined && codexRun === undefined && /^gpt-/i.test(provenance ?? '')) {
      console.error(
        'stamp-exec-model: a Codex spec-pass stamp needs --codex-child <thread id> --codex-agent-path <path>, or --codex-run <thread id> (the helper that reviewed this plan); nothing stamped, the plan stays a stub',
      );
      return 2;
    }
    if (codexChild !== undefined || codexRun !== undefined) {
      // Review round 1: the child is bound to THIS plan by its agent name, `plan_<id>`.
      let planIdArg = null;
      try {
        planIdArg = planIdOf(String(idOrName ?? ''));
      } catch {
        // not a plan id or basename: refused just below
      }
      const agentPath = flags['codex-agent-path'];
      if (!planIdArg || (codexRun === undefined && !agentPath.endsWith(`/plan_${planIdArg}`))) {
        console.error(
          `stamp-exec-model: Codex helper ${codexRun ?? codexChild} has agent path ${agentPath}, which does not name plan_${planIdArg ?? '?'}; nothing stamped, the plan stays a stub`,
        );
        return 2;
      }
      const slash = provenance.lastIndexOf('/');
      // plan 8815: sol-run writes the log under the account CODEX_ACCOUNT picks; read it there.
      let runSessions = {};
      if (codexRun !== undefined) {
        const { codexHomeFor, resolveCodexAccount } = await import('./codex-transport.mjs');
        const home = codexHomeFor(resolveCodexAccount({ env: process.env }));
        runSessions = { sessionsDir: join(process.env.CODEX_HOME || home, 'sessions') };
      }
      const review = resolveCodexSpecPassReview({
        ...runSessions,
        childId: codexRun ?? codexChild,
        agentPath,
        runPlanId: codexRun !== undefined ? planIdArg : null,
        model: provenance.slice(0, slash),
        effort: provenance.slice(slash + 1),
      });
      if (!review.verified) {
        console.error(
          `stamp-exec-model: Codex helper review is incomplete (${review.reason}) — nothing stamped; the plan stays a stub`,
        );
        // a read/search failure is retryable (exit 1); an identity refusal is final (exit 2)
        return review.transient ? 1 : 2;
      }
      specCostLiteral = specCostFrontmatterValue(review.usage);
    } else {
      specCostLiteral = specCostFrontmatterValue(
        // plan 6486 (S1): with --cost-agent, the helper's own transcript, never the main
        // session's running total (a missing helper file stamps null, it does not fall back).
        resolveSpecPassCost(costAgent !== undefined ? { agentId: costAgent } : {}),
      );
    }
  }

  // plan 7009 (Design 5, S2): the per-plan spec-lock backstop. Once per invocation (the axis
  // preflight can run again on a moved tip and would print twice), --spec-review only (never
  // exempt-mechanical), --dry included, before anything is written. The run is --lock-run when
  // given, else the coordination session id, with no random fallback: a random id could never
  // match a holder. A malformed --lock-run is a usage refusal; only the lock read itself fails
  // open (warn and stamp unguarded).
  let lockWarn = null;
  if (specReview && specReview !== 'exempt-mechanical') {
    let lockRun;
    try {
      lockRun = resolveRunId({ run: flags['lock-run'], random: false }).run;
    } catch (e) {
      console.error(`stamp-exec-model: ${e.message.replace('--run', '--lock-run')}`);
      return 2;
    }
    let lockPlanId = null;
    try {
      lockPlanId = planIdOf(String(idOrName ?? ''));
    } catch {
      // not a plan id or basename: the stamp's own resolution refuses later
    }
    if (lockPlanId) {
      let view = null;
      try {
        view = planLockView(resolveMain({ assertMaster: false }), lockPlanId);
      } catch {
        view = null;
      }
      const stance = specSweepLockStance(view, {
        planId: view?.id ?? lockPlanId,
        run: lockRun,
      });
      if (stance?.refuse) {
        console.error(`stamp-exec-model: ${stance.refuse}`);
        return 2;
      }
      lockWarn = stance?.warn ?? null;
    }
  }

  // plan 3973 (T2): the execModel axis, unchanged in every field — only its container
  // changed (an object literal handed straight to stampFrontmatterAxis before this plan;
  // now a named `execModelAxis` folded into `opts.axes` alongside an optional cloud-exec
  // axis, so a combined `--cloud-exec`/`--move` invocation lands both in ONE commit).
  const execModelAxis = {
    tool: 'stamp-exec-model',
    // plan 2892 — the pre-stamp promotability gate. A stamp-lib preflight, NOT a check out
    // here, for the same reason stamp-cloud-exec's gates are: only the lib can hand us the
    // ff-synced body from inside the coord checkout, and only AFTER assertStampableStatus
    // has refused an in-progress/ or archive/ plan. It runs identically on --dry.
    //
    // Scoped to --spec-review because that flag is what flips `stage: specced`; a plain
    // execModel re-stamp changes no stage and must not start refusing the older,
    // non-canonical bodies it has always been able to re-route.
    preflight: (body, ctx) => {
      if (specReview && ctx.status === DRAFTS_FOLDER)
        throw Object.assign(
          new Error(
            'This plan is still being discussed. Move it to ' +
              PENDING_APPROVAL_FOLDER +
              '/ once the open choices are settled before reviewing it.',
          ),
          { fatal: true },
        );
      if (specReview) {
        // Judge the body AS IT WILL BE WRITTEN: the stage flip plus the Status-token
        // completion below. Judging the raw body would report the very STUB token this
        // stamp is about to fix as a blocker the operator must fix first.
        let projected = specSpeccedBody(body, { status: ctx.status, move: ctx.move });
        // plan 6580 T1: the same call's cloud axis is written after this one, so project its
        // own mutateBody too, in write order, before judging. A call that corrects a typo'd
        // `cloudExecRubric` list (`--cloud-exec false --rubric 6-yes`) is then judged on the
        // corrected list, not refused for the one it is about to replace.
        if (cloudAxis) projected = cloudAxis.mutateBody(projected, ctx);
        // plan 3943: `specReview` (this invocation's own flag value, already in scope) is
        // threaded through so the blocker can skip the verdict-section requirement for
        // `exempt-mechanical` — no judgment pass happened there, so there is no verdict to
        // require. The verdict CHECK ITSELF stays entirely inside findPromotionBlockers;
        // this is passing data the caller already has, not a second check out here.
        const blockers = findPromotionBlockers(ctx.newBasename, projected, {
          status: ctx.move?.targetStatus ?? ctx.status,
          specReview,
        });
        if (blockers.length)
          throw Object.assign(new Error(promotionBlockerMessage(ctx.newBasename, blockers)), {
            fatal: true,
          });
      }
    },
    mutateBody: (body, ctx) => {
      // Plan 2973: judged against the body AS IT ARRIVED (before this tool's own
      // execModel/specReview writes below) and using ctx.newBasename — the basename this
      // plan will actually carry on disk once the rename (if any) lands, so the printed
      // remediation command names the same id an operator sees in the tree.
      //
      // Plan 4195: unless this same invocation also stamps cloudExec itself (cloudAxis set,
      // axes[1], runs after this axis) — that axis writes a validated true/false unconditionally
      // before the commit lands, so the arriving body here would always look key-less even
      // though the pushed commit is correct. Stays null in that case.
      if (!cloudAxis) cloudExecWarn = cloudExecUnstampedWarning(ctx.newBasename, body);
      body = upsertFrontmatterKey(body, 'execModel', target);
      if (specReview) {
        body = upsertFrontmatterKey(body, 'specReview', specReview);
        // Plan 3004: the spec-pass provenance stamp. `undeclared` is a real recorded value,
        // not a skipped write — it separates "this caller predates the flag" (every cloud
        // sweep until its routine prompt is updated) from a plan never spec-passed at all,
        // and mirrors record-review.mjs's provenance-undeclared precedent. The value is a
        // labeled SELF-REPORT of the stamping session's model/effort, never harvested or
        // inferred (plan 3004's A1-over-A2 ruling: a wrong inferred value carries
        // true-value confidence; a self-report is at least labeled as one).
        // exempt-mechanical gets NO specReviewBy at all: there was no judgment pass to
        // attribute, and `undeclared` there would read as a real-but-unlabeled pass.
        if (specReview !== 'exempt-mechanical') {
          body = upsertFrontmatterKey(body, 'specReviewBy', provenance || 'undeclared');
          // Plan 3609 (E2): the session-cumulative cost captured above, or the literal `null`
          // when it could not be resolved — NEVER a silently-zeroed value. No key at all on
          // exempt-mechanical (E4(a), same line this block is already scoped by).
          body = upsertFrontmatterKey(body, 'specCost', specCostLiteral);
        }
        body = specSpeccedBody(body, { status: ctx.status, move: ctx.move });
      }
      return body;
    },
    commitSubject: ({ basename }) => `docs(plans): stamp ${basename} execModel: ${target}`,
    dryPreview: () => {
      const lines = [`[dry] set execModel: ${target}`];
      if (specReview)
        lines.push(
          specReview === 'exempt-mechanical'
            ? `[dry] set specReview: ${specReview}; stage: specced (no specReviewBy/specCost — nothing to attribute)`
            : `[dry] set specReview: ${specReview}; specReviewBy: ${provenance || 'undeclared'}; specCost: ${specCostLiteral}; stage: specced`,
          `[dry] rewrite a **Status:** STUB token to the specced form (no-op if it carries none)`,
        );
      return lines;
    },
    healLabel: ({ basename }) => `stamp ${basename} execModel: ${target}`,
  };

  // plan 3973 (T2): the multi-axis form — `axes: [execModelAxis, cloudAxis?]` — is
  // BYTE-IDENTICAL, with no `move`, to the pre-3973 single-axis call (stamp-lib.mjs's
  // buildCommitSubject collapses to that one axis's own commitSubject(ctx) when
  // `axes.length === 1`), so an invocation with neither --cloud-exec nor --move behaves
  // exactly as before this plan.
  const axes = cloudAxis ? [execModelAxis, cloudAxis] : [execModelAxis];
  const result = await stampFrontmatterAxis({ idOrName, dry, axes, move });

  if (result.dry) {
    console.log(
      `stamp-exec-model: [dry] ${result.basename} → execModel: ${target}` +
        (cloudDescribe ? `; ${cloudDescribe}` : '') +
        (move ? `; move ${result.status}/ → ${result.move.targetPath}/` : '') +
        ' (no changes made)',
    );
  } else {
    console.log(
      `stamp-exec-model: ${result.basename} → execModel: ${target}` +
        (result.newBasename !== result.basename ? ` (renamed to ${result.newBasename})` : '') +
        (cloudDescribe ? `; ${cloudDescribe}` : '') +
        (move ? `; moved ${result.status}/ → ${result.move.targetPath}/` : '') +
        formatStampSuccessLine(result),
    );
    // Plan 2973: WARN-only, printed after the success log so the operator sees the stamp
    // succeeded before the follow-up nudge. Never on --dry (cloudExecWarn stays null there —
    // see the comment where it's declared).
    if (cloudExecWarn) console.error(`stamp-exec-model: WARN — ${cloudExecWarn}`);
    if (lockWarn) console.error(`stamp-exec-model: WARN — ${lockWarn}`);
    // Plan 3004: WARN-only, same never-refuse rationale as the plan body records — a hard
    // refusal would wedge every existing --spec-review caller (the cloud sweep included)
    // until its prompt learns the flag. The stamp itself already wrote `undeclared`.
    if (specReview && specReview !== 'exempt-mechanical' && !provenance)
      console.error(
        'stamp-exec-model: WARN — no --provenance given; stamped `specReviewBy: undeclared`. ' +
          'Declare the spec-pass model/effort next time: --provenance "<model>/<effort>" ' +
          '(e.g. "fable-5/xhigh").',
      );
  }
  return 0;
}

// The exported entry point carries the CLI's exit-code / error-output contract (it used to live in the
// inline `if (process.argv[1] …)` guard), so the root path-compat shim reproduces it exactly.
export async function main() {
  try {
    return await mainCore();
  } catch (e) {
    console.error('stamp-exec-model:', e.message);
    return e.fatal ? 2 : 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exit(await main());
}
