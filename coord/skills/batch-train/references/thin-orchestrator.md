# Claude-lane orchestrator doctrine (thin orchestrator) — Opus decides, cheap workers touch files

**Canonical source for this doctrine; the ONE doctrine file for the Claude lane.** Lifted from the
retired `orchestrated-execution` skill (2026-07-05, plan 1373 D6) when that skill folded into a shared
reference; any legacy reference to an "orchestrated-execution skill" means THIS file.

Lane vocabulary, normalization history, orchestration/worker allocation and bulk-item model policy belong to [Model allocation & spec-pass](../../../../docs/runbooks/plans-workflow.md#model-allocation--spec-pass-plan-1292). Current lane names are [KNOWN_EXEC_LANES](../../../../scripts/coord/exec-model-default-lib.mjs); the default is [exec-model-default.json](../../../../scripts/exec-model-default.json) `defaultLane`, read with `node scripts/exec-model-default.mjs`. This file owns the dispatch contract below, not a second model/default inventory.

Under either lane, obey the workflow's bulk-worker pin and calibration requirements; a heavier bulk model needs the spec-pass reason. The alternate-vendor lane uses its CLI workers for hard writes under this same doctrine.

## The dispatch rule (which mode this plan runs in)

`scripts/coord/claude-lane-dispatch.mjs` → `claudeLaneDispatch({ body })` returns one of two verdicts;
the drain's pick JSON and `claim-plan acquire`'s doctrine print both carry it.

- **`whole-plan-worker`:** the plan body carries `## Execution notes for the drain` (the spec-pass
  front-loaded every call) AND names no coord-spine path. The orchestrator MAY hand the whole plan to
  ONE Sonnet worker through the deterministic conductor (`batch-train`'s car model); no judgment is left
  to protect, so the orchestrator-side rules below have nothing to guard. A worker that hits a judgment
  fork parks it back; that is reported as mis-spec telemetry.
  Working such a plan inline is also allowed, unless it is bulk-shaped (many independent items): then
  dispatch, the zero-dispatch tripwire flags inline work there.
- **`orchestrator-held`:** otherwise. The Opus session holds the judgment and works inline or dispatches
  task by task, under every rule below.
- **Under `/local-drain`** the verdict picks only the helper's model, and the session builds nothing
  itself: `docs/coord/local-drain-loop.md` § Modification 2.
- **In a cloud drain with two builders (plan 9608)** a settled plan goes to a session that is itself the
  Sonnet worker, so this file does not apply there. Once the split is on, an Opus cloud drain gets no
  plan to hand whole: a `whole-plan-worker` verdict it still sees belongs to a plan kept for another
  reason, and it is held like any other (`docs/coord/plan-lanes.md` § Executor lanes and model allocation).
- **Coord-spine hard gate (plan 1704)** is this run-time refusal: a plan touching `COORD_SPINE_PATHS`
  (battery-lock, excl-lock, coord-edit) is never handed whole to a Sonnet helper,
  whatever its execution notes say. Spec-pass still never elects `sol` for a spine plan.

The orchestrator records its inline-vs-dispatch choice in the plan's run notes.

> **Keep-in-sync note (plan 1627, extended by plan 2694):** a condensed copy of the mode test +
> rules 1–4 + § "Bug-fix burndown" + § "Self-yield contract" + the model-pin rule prints at claim
> time from the project `scripts/claim-plan.mjs` (`acquire` on a Claude-lane or `execModel: sol` plan).
> When editing any of those here, update that printed block in the same change — the claim-time print
> is the only copy a plan-executing session reliably sees. **That print is the ONLY sanctioned
> restatement** (it must stand alone in a sibling repo where this file may not exist); every other
> surface points here. The yield-chain cap's number lives in § "Self-yield contract" and in that
> print — nowhere else.

## Overview

The heavy model makes the calls; cheap subagents touch the files. The economics only work if **bulk
content never enters the orchestrator's context** — every rule below exists to protect that invariant.
Review fix rounds follow `docs/coord/review.md` § Stopping rule: `gpt-review` writes the must-fix-only brief itself (`review-fix-brief.md` in its `--out` dir and at `.scratch/gpt-review/<slug>/`, plan 5738; on the Workflow lane generate it with `scripts/review-fix-brief.mjs`); the orchestrator dispatches that brief in a fresh worker context, never fixes inline.

Vendor measurement of exactly this shape (Anthropic, BrowseComp benchmark on Claude Managed
Agents, 2026-07): a **Fable 5 orchestrator + Sonnet 5 workers scored 96% of pure-Fable-5
performance at 46% of the price** (https://x.com/ClaudeDevs/status/2074606063509528855; cookbook
https://github.com/anthropics/claude-cookbooks/blob/main/managed_agents/CMA_plan_big_execute_small.ipynb;
docs https://platform.claude.com/docs/en/managed-agents/multi-agent).

## Inline vs orchestrated — size the mode to the plan

The Claude lane says WHO makes the calls (an Opus session), not HOW MANY subagents to spawn.
Pick the mode by whether there is bulk to protect the orchestrator's context from. `execModel: sol`
picks its mode the same way — the only difference is that the delegated workers are `codex exec`
dispatches rather than Sonnet subagents. (A `whole-plan-worker` verdict skips this test: § The
dispatch rule.)

- **Small plan (~1 day, one surface, judgment dense at every step) → execute INLINE.** The Opus
  session just does the work itself. Dispatching Sonnet workers here adds spin-up latency and
  prompt overhead with no bulk to amortize — and the judgment IS the work, so there is nothing to
  delegate. Precedent: plan 1532 (session 1418, 2026-07-07) ran a one-day schema-axis plan fully
  inline and it was the right call. Rule 3 (write each decision into the plan body as it is made)
  and the mandatory review gate still bind; rules 1–2 simply have no bulk to apply to.
- **Real bulk (multi-file sweeps, many independent workers, corpus passes) → orchestrate.** The
  rules below exist for this mode. Precedent: plan 1251 (session 1264, 2026-07-02) — a heavy
  decision layer over 8 Sonnet workers.
- **The sizing is re-checked MID-FLIGHT, not just at plan start (plan 2694).** This test fires
  once, before work begins; the classic miss is a burndown that starts as "one worker fixes the
  red tests" and turns out to hold several independent root causes. When that shows up, resize —
  see § "Bug-fix burndown" and § "Self-yield contract" below, which are this test applied to a
  fix loop already in progress.

## Rules

1. **Never bulk-read or bulk-edit yourself.** Subagents (explicit `model` pin on every call, `sonnet` by default —
   never inherited) do the reads, searches, and edits; you consume conclusions and decide.
2. **Verify through gates, not eyes.** Tests, build, the review fan-out — never by reading subagent
   diffs. The moment you read diffs to trust them, you pay double and the mode is pointless. No test
   covers the risk? Add the test — cheaper and permanent. **Before the one foreground push, run
   `node scripts/project/push-preview.mjs --run`.** It lists and runs exactly the name-paired
   tests the push will run; a red never blocks the push: fix it now or file a plan.
3. **Write each decision into the plan body as it is made** (edit-plan / same-session commit). The
   session dying must lose nothing: the refined plan is the durable artifact, the orchestrator context
   is disposable.
4. **Mis-spec tripwire:** three consecutive delegations that needed no judgment call from you → the
   plan should have carried `## Execution notes for the drain` (and so earned `whole-plan-worker`).
   Record that in the plan's run notes as spec-pass telemetry, and finish the plan; there is no
   re-stamp, because the lane is already `claude`. **Carve-out for `execModel: sol` (plan 3341, reaffirmed by plan 3461):**
   this tripwire does NOT apply — a mechanical-looking stretch of delegations is the POINT of the sol
   lane, not evidence of mis-routing (a sol plan is stamped precisely BECAUSE the work is
   mechanical, whether that stamp came from the executor-lane default in `scripts/exec-model-default.json`
   or from an explicit operator instruction while a Claude lane held the default — neither changes
   this carve-out). That lane's own escape valve is the repeated-finding rework rule instead (operator ruling
   2026-08-29, replacing the fixed 2-round cap): the SAME gate/review finding comes back unfixed
   after two consecutive Sol rework rounds, and the orchestrator finishes that finding on the normal
   Claude lane and records the switch naming the finding; a round that shrinks or changes the
   finding set keeps Sol, no round limit. Rule text: `docs/coord/plan-lanes.md` § Executor lanes
   and model allocation.
5. **Zero-dispatch tripwire (mirror of rule 4; plan 1747).** Rule 4 catches over-delegation; the
   opposite failure — a bulk-shaped Claude-lane plan that never delegates at all — is caught
   deterministically by a WARN-only Stop hook (`scripts/hooks/bulk-fable-zero-dispatch-tripwire-stop.mjs`).
   It fires when a session on a standard `worktree-<id>-<slug>` branch is executing a Claude-lane plan whose
   `summary`/H1 matches bulk-shape language ("batch", digit+item/record/holdout/battery, "corpus",
   "sweep"), has crossed ~40 inline Bash/Read/Edit/Write ops, and has made zero Agent/Task dispatches —
   mirroring the plan-1629 finding on plans 1707 and 1674. Advisory only (a `systemMessage`, never a
   block); does not fire on batch-train branches or `sol` sessions. (Detection quality: a
   structured `bulkShaped: true` stamp wins over the prose heuristic, plan 1753; efficiency: the per-Stop
   transcript tally is incremental, plan 1754.) **Carve-out for `execModel: sol` (plan
   3341, decided this session):** this tripwire stays Claude-lane-ONLY and deliberately never fires on a
   `sol` plan. A `sol` plan's cheap workers are `codex exec` dispatches, not Task/Agent subagents, so
   zero Sonnet-subagent dispatches is the EXPECTED steady state on that lane — admitting `sol` here
   would fire the tripwire on every `sol` plan that ran exactly as intended. That lane's escape valve
   is the rework cap (rule 4's carve-out above), not this hook. In a cloud drain, start a Sol writer with exactly `node scripts/sol-run.mjs --cloud --model <SOL_EXECUTOR_MODEL> --cwd <worktree> --prompt-file <abs path> --log <abs path>`, as its OWN Bash call with nothing chained before or after (no `cd … &&`, no `;`, no pipe, no leading env assignment); `--cloud` runs `danger-full-access` and refuses `--fake-child` and every sandbox except `read-only`, which a writer never passes, and that prefix is allow-listed in `.claude/settings.json` (plan 4456), so it skips the auto-mode classifier that refuses a hand-typed `codex exec` writer. Never hand-type a `codex exec` writer in the cloud.

## Worker sizing & checkpoint commits (operator ruling 2026-08-01, plan 2683)

A big work wave dispatched to ONE worker serializes independent file clusters and risks the
worst-case loss: the worker dies at its context limit with the whole diff uncommitted. Observed
same session: a 21-item review fix wave in one Sonnet worker ran 45+ minutes to ~500k context with
an 18-file/1000-line diff sitting uncommitted; three other workers that session stalled at large
context without even sending their report (work done, report lost).

- **Split by disjoint FILE CLUSTER when a wave exceeds ~8 items or ~3 clusters.** Parallel workers
  in one shared worktree are safe iff their allowlists don't overlap: each stages by explicit path
  (`git add <file>…`, never a directory) and retries ~20s on an `index.lock` collision. One
  worker per cluster (e.g. driver files / batch+apply files / study+tools files), each with its
  own SCOPE block and its own commit.
- **Checkpoint commits are mandatory on long dispatches.** Instruct every worker on a >~30-min task
  to commit completed, internally-green work BEFORE continuing (`…-checkpoint` suffix is fine); a
  single end-of-task mega-commit is the anti-pattern. The orchestrator owns pushes either way.
- **Expect the silent-stall shape:** a worker that goes idle without a report has usually FINISHED
  and failed to send (context exhaustion at the finish line). Before re-dispatching, check the
  worktree for its commit/diff — verify through gates, don't re-run the work.
- Single-worker remains right when items share deep sequential dependencies on the same files —
  then sequence phases, don't parallelize the collision.

## Bug-fix burndown — triage into clusters, THEN fan out (plan 2694)

§ Worker sizing above is the general wave-splitting rule; this is its fix-loop specialization,
and it is where the shape bites hardest. A red-test / review-finding burndown handed to ONE
worker is serial by construction — fix → re-run tests → read output → next failure, with every
test dump and file read staying resident — and a dispatched worker **cannot** fan out its way
back (subagents have no Workflow tool, the project `CLAUDE.md`). So it degrades superlinearly: the
last bugs cost far more than the first. Measured: plan 2683's execution session (2026-08-01), one
fix worker at 45+ minutes and ~500k context, still not done.

- **Triage FIRST, always — never fan out on a raw failure list.** Group the failing tests /
  findings by ROOT CAUSE and by write-set before dispatching any fix work (a cheap Sonnet triage
  dispatch, or an inline read of the failure list when it is short). N failures are frequently 1
  bug; fanning out before triage wastes N−1 agents on the same fix and produces conflicting edits
  to the same file. The triage output IS the unit of dispatch: a cluster = one root cause plus
  the files it touches.
- **Fan out per CLUSTER, not per failure**, once triage shows ≥2 independent clusters. One scoped
  fix agent per cluster: fresh context, `model` pinned EXPLICITLY (sonnet default), a
  `## SCOPE — DO NOT EXCEED` block whose allowlist is that cluster's files and whose
  must-not-touch names every OTHER cluster's files, and the exact failing test command(s) written
  into the prompt. One cluster → one agent, no ceremony; the fan-out is not the goal, the context
  split is.
- **Disjoint write-sets are a HARD precondition** — the same constraint
  `docs/coord/subagents.md` § Worker sizing — split a big wave by disjoint file cluster already states for batch lanes.
  Clusters whose files overlap stay SERIAL inside one agent, or take worktree isolation with an
  explicit merge step. Each parallel agent stages by explicit path (`git add <file>…`, never a
  directory) and retries ~20s on an `index.lock` collision, exactly as § Worker sizing requires.
  **This is the sanctioned carve-out to "no two write-capable sessions on one working tree", not
  an exception someone forgot** (operator ruling 2026-08-01, plan 2683 — see § Worker sizing).
  The umbrella rule governs independent SESSIONS, which have no shared owner; here ONE
  orchestrator owns the tree and hands each agent a provably disjoint slice of it. Two things
  keep that honest and neither is optional: allowlists that genuinely do not overlap, and
  explicit-path staging so the shared git index is never asked to guess. Lose either and you are
  back to the failure the umbrella rule exists to stop — so if you cannot prove disjointness,
  run the clusters serially. **`batch-train` cars are NOT covered by this carve-out**: that
  skill's one-car-at-a-time rule is about members of a train, and it stands unchanged.
- **Verification split: targeted per agent, ONE full suite at the end.** Each fix agent verifies
  with single-file / targeted runs only (ticket-free per the queued-run rule); exactly ONE queued
  full-suite + typecheck runs after all clusters have merged. Per-agent full-suite runs thrash
  the serialized test queue and are the fastest way to turn a fan-out win back into a loss.
- **The invariant does not relax because the work is "just fixing".** The orchestrator owns
  pushes, verifies through gates rather than by reading each agent's diff (rule 2), and consumes
  each agent's handoff — not its transcript.

## Self-yield contract — a dispatched worker bounds ITSELF (plan 2694)

Hang detection is not a budget. The only worker-liveness trigger that exists anywhere is _silent
hang_ (output-file mtime staleness → `TaskStop`, per the project's own orchestrator design spec
§ Error handling); a worker that is still actively working — just slower and worse at 400k
context than it was at 40k — trips nothing. So the bound goes INSIDE the dispatch, and the worker
enforces it on itself.

Every fix-loop / burndown dispatch prompt carries this block **verbatim, inside the prompt text**.
A budget stated NEXT to the prompt never reaches the worker:

> **Budget + yield.** You have **20 minutes wall-clock or 5 distinct root-cause fixes, whichever
> comes first**. On breach do NOT keep going: (1) commit whatever is complete and internally
> green (a `…-wip` subject suffix is fine) and push it under the repo's standard push discipline
> — do NOT invent a push shape here — then confirm the tip reached origin; (2) leave the tree
> CLEAN — revert (`git checkout -- <path>`) anything half-done you did not commit, never leave
> uncommitted dirt for the next worker to inherit; (3) return `status: "yielded"` with a COMPACT
> handoff — `fixed[]` (one line each), `remaining[]` (the still-failing tests / findings),
> `root_cause_notes` (what you learned that the next worker should not have to re-derive),
> `files_touched[]`, `files_reverted[]`; (4) STOP. Returning under budget with work remaining is
> a SUCCESS, not a failure. Grinding past it is the failure.

The orchestrator then **verifies the push actually reached origin** (a worker's own push can die
silently at its turn end — the worker's own push attempt is belt-and-suspenders, never a transfer
of ownership; the orchestrator owns pushes and owns the recovery, which follows the project's
existing push-retry rule rather than anything invented here: the project `CLAUDE.md` § Push retry
discipline — probe `push-queue-status.mjs` before ANY retry, because a silent push is presumed
QUEUED, not dead), confirms the tree is clean, and dispatches a **FRESH** worker on the same
cluster with that handoff — new context, work already committed — repeating until the cluster is
green or a bound is spent.

- **The yield chain is capped: 3 consecutive yields on one unit, then park it.**
  **This is the ONE definition of the cap** — every other surface (the drain runbooks,
  `batch-train`'s derailment rule, `claim-plan.mjs`'s claim-time print) points here rather than
  restating the number, so retuning it is a single edit plus the keep-in-sync note above. Without
  the cap, "a yield is not an attempt" makes the fix loop unbounded — a worker that yields forever
  never spends the 2-tries-per-cluster bound. A 4th yield means the unit is bigger than the
  burndown model can absorb or the budget is mis-sized for it; either way that is a decision, not
  more dispatching. Park with the accumulated handoffs as the question.

- **This is a graceful yield, not a kill.** Nothing is terminated mid-flight, so it does not
  collide with the project's own parallel-drain design spec's never-kill-in-flight
  rule: the task is bounded at dispatch time and the worker returns of its own accord with its
  work committed. It generalizes the continuation-worker pattern already in that spec
  (§ Blocked-plan triage) — a handoff plus a fresh worker resuming the existing pushed branch.
- **The numbers are defaults, not physics.** 20 min / 5 fixes are the pinned starting values;
  tune them per dispatch when the work's shape justifies it. The CONTRACT — declared budget, WIP
  commit, compact handoff, fresh re-dispatch — is what binds.
- **Do not conflate it with the session-level window wip-push** (a session that works a
  Claude-lane plan inline, under `/orchestrate` or after a hand pickup, pushing WIP because the weekly
  usage limit was reached).
  That is an orchestrator saving its own run; this is one dispatched worker bounding its own
  context. Both can be in play at once and neither implies the other.

## Red flags — you are about to break the invariant

| Thought                                   | Reality                                                                                                          |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| "Faster to read/edit it myself"           | Each such read is bulk content at heavy-model prices, resident in context for the rest of the session. Delegate. |
| "I need to see the diff to trust it"      | That's what gates are for (rule 2).                                                                              |
| "Writing subagent prompts takes too long" | A good prompt is your decision made explicit — that IS the judgment work you're here for.                        |
| "I'll record decisions at the end"        | Sessions die mid-work. Rule 3 is per-decision, not per-session.                                                  |
| "12 tests are red — 12 fix agents"        | Triage first. N failures are frequently 1 bug; un-triaged fan-out means N−1 agents editing the same file.        |
| "It's still making progress, let it run"  | Progress at 400k context is not progress at 40k. The budget is the point — yield and re-dispatch fresh.          |

## Common mistakes

- Letting subagents inherit the orchestrator's model — pass `model` explicitly on every dispatch.
  Claude Code's `Task`/`Agent` dispatches and `Workflow` `agent()` stages ALL inherit the session
  model unless overridden, so in an Opus session an unpinned dispatch is silently an Opus worker
  at Opus prices (observed: the plan-1592 session's unpinned Explore agent, 2026-07-08).
- Delegating the _judgment_ along with the bulk work: the subagent reports findings, the orchestrator
  decides. If a subagent prompt contains "decide whether…", reconsider it.
- Holding scope debates in conversation instead of amending the plan body (that's just spec-pass done
  late — do it in the artifact).
