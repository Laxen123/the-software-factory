---
name: spec-pass
description: Review a plan stub against the repo, settle its framing and acceptance criteria, then stamp and route it. Use for standalone passes, board sweeps and executor-lane decisions. Use a high-reasoning reviewer (Fable or Opus on Claude) and the model and effort pins in the applicable runtime. Never run on the drain/executor model.
---

# Spec Pass

Leave `drafts/` alone even when named. Skip every ID in the lock result's `drafts` list. Settle technical questions in the pass itself. Never send a plan to drafts.

Find plans with `node scripts/plan-store-ref.mjs list --repo <checkout>` (id, file name, path and lifecycle folder, no plan text). Read a stub's text, frontmatter, summary and file list, and its board state, with `read <id-or-exact-path> --repo <checkout>`. Use the owning writers for changes. On an authority fault, stop using projected copies. Historical evidence keeps its stated Git pin.

Verify the design against the repo. Step 4 is the shared verdict authority, including board-pass Phase 2 re-verdicts. A newly specced plan exits `pending-approval/` in the same pass, normally to `ready/` or the applicable waiting lane.

A push-, land- or deploy-time stop on a test result or wall clock requires the operator's yes for that step, by plan. Ignore retired land-gate stamps.

## FIRST ACTION — rename this chat, before anything else

Use [the rename step](../rename-session-step.md) before lock acquisition, fetch or plan reads. Name a pass launched on one named plan `specpass-<id>`, otherwise `specpass`. If an unnamed pass acquires exactly one, rename again to `specpass-<id>`.
Helpers skip renaming. A pass inside another skill keeps that skill's chat name. Follow the rename procedure's host exceptions and clipboard fallback.

## Procedure (per plan)

Before any plan body read or verifier dispatch, including on one plan, run:

```bash
node scripts/spec-sweep-lock.mjs acquire --plans <id>,<id>
```

Read-only id listing may precede acquire. Use comma-separated IDs without spaces. `--pending` takes the capped set of waiting stubs (step 5), and `--plans` trims requests over the cap. `deferred` lists the plans left for another pass. Keep the printed `run`; `--run <id>` overrides the session ID. Follow [lock results](references/locks.md) for each exit code, renewal and release.
A pass never waits for another pass. Report plans another pass holds and leave those plans with that pass. Take its verdict from `origin/master` once it appears, and re-challenge only where you have a concrete reason. Relate and fold only plans your pass holds. Report likely folds or batches involving another holder in the verdict and report for the next board pass.

### Before step 1: relate the plans, then give each plan its own helper (plan 6486)

**Re-check each stub** before relating it, before dispatch and before its stamp. Re-read frontmatter from `origin/master` and run `node scripts/claim-plan.mjs status <id>` separately for each ID. Skip a plan selected as a stub if it is no longer a stub.
If another session holds the claim, skip all writes and stamps, use no claimed override and send the findings to its builder by message or board, and include them in the report. A one-stub pass re-checks immediately after acquire. Release locks on plans you will skip at the re-check.

**1. Relate the plans.** Read the summary, file list, category, epic keys and Blocked-by line and the open board. Record relatives and whether they share files, a fault, an order dependency, a duplicate or a contradiction. Use `parseFilesThisPlanChanges` in `scripts/coord/plan-file-list.mjs` for shared files. Include every open task of the same epic via `node scripts/epics-view.mjs <slug>`. <!-- dangling-ok: epic view is a project script -->

**2. Dispatch.** On Claude, for two or more stubs, give each plan its own fresh `builder` helper (`subagent_type: "builder"`, the helper without the publishing tools (`mcp__claude-artifacts__*` and `mcp__claude_ai_Claude_Docs__*`)) with `model: opus` and `effort: xhigh` explicitly pinned. Where the Agent tool does not list `builder`, start a fresh session in the repo so its helper definitions load, or dispatch another listed type you have checked excludes both publishing families (`mcp__claude-artifacts__*` and `mcp__claude_ai_Claude_Docs__*`) and holds the tools this job needs, with the same model pin; never `Explore` or `Plan`, which keep the Claude Docs tools; `general-purpose` only in a project without helper definitions whose own session's tool list shows neither family (a helper inherits its parent's connectors, and a plain headless `claude -p` session holds the Claude Docs tools). Never leave the type out: that starts the unrestricted default helper. Otherwise take one stub inline and leave the others as stubs, as below. Use one foreground message, without forks or worktree isolation. Renew the locks immediately before dispatch and record each returned `agentId`. Wait for every helper. Keep related plans in separate briefs.
**Opus or Astra (plan 8815).** On Claude, `reviewer` in `scripts/spec-review-default.json` says who reviews each plan: `opus` (the dispatch above) or `astra`. Read it with `git show origin/master:scripts/spec-review-default.json` after a fetch, never from the checkout, which can be old. An absent file means `opus`. Any other value: stop and say so. A request that names one of them wins for that run and leaves the file alone. It covers every spec pass Claude runs: single passes, board passes and the scheduled cloud sweep. A pass that cannot reach Codex reviews with Opus and says so. For `astra`, follow [the Astra reviewer](references/astra.md), also for one stub. <!-- dangling-ok: the switch is project config -->
On Claude, changing a helper model or effort pin is the operator’s call. No helper runs on Fable.
A native Codex pass, including one started by board-pass, defaults to an Astra orchestrator and a fresh `gpt-6.3-astra` xhigh helper for every plan, including one stub. Each Astra plan helper can delegate bounded read-only research to eligible non-Astra subagents. The parent owns all writes. Use the Codex brief changes below and [Codex runtime](../codex-runtime.md#spec-pass-helpers).
Other sessions unable to dispatch Opus xhigh take one stub inline under their runtime (see [Grok runtime](../grok-runtime.md)) and leave the others as stubs. Keep the model and effort pins when dispatching.
**Where the host's runtime permits one stub without a helper, read both this skill and [the helper reference](references/helper.md), then do steps 1 to 4 yourself.**

**The helper's brief.** Fill in the placeholders and keep the fixed goal, Plan and Lock lines for the dispatch guard. Use the template as written on Claude.

```
## SCOPE - DO NOT EXCEED
1. Goal: run spec-pass steps 1 to 4 (coord/skills/spec-pass/SKILL.md) on plan <id>, and on no other plan.
2. You may write: plan <id>'s body, only through `node scripts/edit-plan.mjs <id> --body <file> --base-sha <sha>`.
   The frontmatter keys you may write inside it: `summary`, `spendClass`, `loop`, `epic`, `epicStep`, `liveData`, `runRecords`.
   Keep `summary` true to the body you write: what the plan does, never what it waits on.
   Leave `evidence` as it is: propose a new class in your return, and the main session stamps it.
3. You must not: stamp (no stamp-exec-model, stamp-cloud-exec or stamp-evidence), move any plan, touch the lock,
   edit any other plan, ask the operator, start helpers of your own, or run anything in the background.
4. Report, don't fix: anything outside plan <id> comes back in your return.

Plan: <id> <basename>. Verify against origin/master <sha>.
Lock: run=<the run acquire printed, also after an exit 4 for a plan in reacquired or rollbackFailed; the single word unlocked instead of run=<…> only for a plan the run holds no lock on after an exit 4 and that is absent from taken, reacquired, rollbackFailed, lost, heldByOthers and deferred>
Its relatives, and what to check against each: <id: relation, what to check> ...
Read coord/skills/spec-pass/references/helper.md in full, then: verify the claims against the repo, open the
committed text of every operator decision the plan cites and compare its reach with the plan's, challenge the framing, write the acceptance lines, apply the exit test, and, for a plan that names an epic, the Epic check; write the corrected body with its
`## Spec-pass verdict` section through edit-plan.mjs (the body stays `stage: stub`; the main session stamps).

Return, and then stop:
- your verdict per check (C1 to C5), the litmus line and the exit-test line;
- the stamps you propose: lane (with the default lane you read), cloudExec (+ env, + reason and rubric numbers if false), evidence, spendClass, loop;
- the epic you wrote or propose: `epic:` (a slug, or `none`) and for a task `epicStep:`, with the Epic check line;
- the route you propose (ready, or which waiting lane and the Blocked-by text, with the three why lines for an operator lane);
- every step that needs a paid AI key, the way to do it on a subscription (or why there is none), what the whole job costs on the key, and, for anything but one of the project's small jobs, whether the plan carries the operator's recorded yes to that key;
- any question that is the operator's, each with its [axis: <tag>] and your recommended answer;
- every `## Session decisions` line you wrote that fixes what a visitor or a search engine is told;
- any relation to another plan that this brief did not name;
- whether your edit-plan write succeeded (the command's last lines), and the base sha you used.
```

**Native Codex brief.** Keep the fixed goal, Plan and Lock lines. Apply these replacements to the template.

- Replace point 2 and its continuation lines with read-only scope and permission to propose body and frontmatter edits.
- Keep point 3's prohibitions and explicitly forbid claiming a plan or writing files. For a reviewer verified as Astra, replace the ban on starting helpers with permission to assign bounded read-only research to eligible non-Astra subagents under the [Codex runtime](../codex-runtime.md#spec-pass-helpers).
- Replace the corrected-body write instruction with a request for proposed body changes and the verdict. Keep the verdict checklist and replace the last return bullet with the captured base SHA, proposed edits, reviewer's thread ID and agent path.
- For a relay, require the same helper to resume the review after the parent returns the evidence.

**3. Collect results.** A helper returns and stops. Undo any stray writes outside its scope. A helper with an incomplete result or a failed start or run leaves its plan a stub.

**4. Reconcile and apply.** Compare the returns and original relations side by side. Settle order and contradictions and propose folds under step 5. **Check every start question yourself before you ask it, forward it, park the plan for it or accept `6-yes`**, whether it came from a helper or is your own: a confirmed goal, or a [standing approval for a routine repair](references/helper.md#epic-keys-and-routing) whose five facts hold, is already the go. Then drop the question, record the evidence and the rule under `## Session decisions` and route the plan on. This holds in an interactive pass, a board pass and an unattended pass alike.
Ask the operator the questions that remain when the operator is in the session and park them when not (step 3b).
Read the actual `## Session decisions` before stamping. A decision fixing what a visitor or search engine is told, two numbers for one thing included, stays the session's unless [the order](../../../docs/coord/plan-lanes.md#grill-at-spec-time) asks it. One that it asks goes to the operator under trigger (b): before the stamp when the operator is in the session, parked under step 3b when not. (2026-12-24, plan 8627)
Check the proposed evidence class, stored summary (again after any operator ruling), and today's lane toggle. Follow [applying the verdict](references/verdict.md) for evidence, provenance, cost and tool order.

**5. Never thinner, only fewer.** A run holds at most 8 plans when they share one category and at most 4 when they span categories; `acquire` picks them, same-category plans first, and lists the rest as `deferred` for the next pass (operator 2026-12-07, plan 7587). Give each plan the run holds a whole helper. Plans whose helpers cannot start or hit usage limits stay stubs. Release locks on unchecked plans.

### Steps 1 to 4, per plan (a helper's work, or yours for a single stub)

1. **Verify load-bearing claims against the repo.** Pin the verification SHA and follow [C1–C5 and the Epic check](references/helper.md#verify-the-plan).
2. **Challenge the framing.** Check other explanations, structural fixes and existing decisions. See [framing](references/helper.md#challenge-the-framing).
3. **Write acceptance criteria.** Follow [acceptance and the exit test](references/helper.md#acceptance-and-the-exit-test), including the read-only dry run or replay before claiming equal output.
   3b. **Make the front-loadable calls NOW — the exit test (operator 2026-07-03).** Use the helper reference's [exit test and grill triggers](references/helper.md#acceptance-and-the-exit-test). What is the operator's question at all follows [the order](../../../docs/coord/plan-lanes.md#grill-at-spec-time). The main session owns questions and parks. In an interactive standalone single-plan pass with the operator present, ask genuine operator questions before stamping, with recommended
   answers. In an autonomous or batched pass, record and park them. See the routing table for multi-plan passes with the operator present.
4. **Stamp the verdict.** Before each stamp re-check eligibility and renew the run's locks; use `--lock-run <run>` for a nondefault run. Write `## Spec-pass verdict` with C1–C5 tags, a litmus line and an exit-test line before stamping. `exempt-mechanical` skips the verdict. Apply the helper's proposed axes, including the [cloud rubric](references/cloud.md), after reconciliation.
   Keys, Files list and axes are in the [helper reference](references/helper.md#write-the-verdict-and-propose-stamps).
   4b. **Check the NAME while you are stamping (plan 2329).** Use [Plan naming](../../../docs/coord/plan-lanes.md#plan-naming). Note legacy category or country-token errors in the verdict and leave the filename. Use `uk` in the plan name and operator-facing prose, `GB` in machine/ISO contexts only.
   4c. **Tool ORDER for applying the verdict.** Write the body first at its captured base SHA, then use the combined stamp and route. Follow [applying the verdict](references/verdict.md) for the command and fallback. Release the plan after its last write.
5. **Batch mode only (the main session, after the helpers return; Before step 1 point 4):** Revisit the cross-plan relations after helpers return. Check folds, duplicates, contradictions, priority inversions and execution-batch candidates. Apply [share a land](../batch-train/references/share-a-land.md). A multi-plan spec pass is a sweep. An execution batch shares a later worktree and land.
6. **Routing-time batch step — EVERY pass that readies a plan, single-plan passes included.** After every move to `ready/`, including one-plan passes and the cloud sweep, fetch and take the entire current ready pool on `origin/master` plus the newly readied plans. Use `node scripts/batches-view.mjs` for the roster and ready plans by category. Read candidate `execModel`, `loop`, `cloudExec`, `cloudEnv` and seed-write banners. No helper is needed.
   Compare the pool and existing proposed folders with [share a land](../batch-train/references/share-a-land.md). Follow [persist batches](../batch-train/references/persist-batches.md) to create or enlarge a proposed batch or add a README “Not batched” reason for each plan without a partner. Report changed batches with members, lane, each `execModel` and banner reasons for operator veto.

Finish by releasing the run's remaining locks.

## Tasks of an epic

Run steps 1 to 4 and route each reviewed task out of `pending-approval/`, whoever holds the epic claim. Use the normal lanes, park rules and lane door. A failed helper leaves a stub. Apply the [epic key rules](references/helper.md#epic-keys-and-routing) before stamping and report each routed task's keys, lane and any doubt.
The epic orchestrator owns the epic file, goal, proof and steps. Report changes it needs. An orchestrator who wants to check a task first acquires its spec lock before moving it to `pending-approval/` and releases after stamping and routing. Its lock expires. The unattended cloud sweep reports fold candidates and uses its envelope’s exception for legacy review debt.

## The execModel litmus test

Can the acceptance criterion be stated precisely NOW, before contact with the data? **Yes → front-loadable.** The criterion itself gets discovered during the work → **interleaved.**
Use [lane and dispatch](references/helper.md#lane-and-dispatch) for the live toggle, exceptions and execution notes.

**Hard gate — coord mutex/write-spine surfaces (plan 1704).** A plan whose steps touch the project's coord
lock or write-spine scripts (the project: `scripts/coord/battery-lock.mjs`, `scripts/coord/excl-lock.mjs`,
`scripts/coord/coord-edit.mjs` — or extract/move their logic) is NEVER elected for `sol`, and on the Claude
lane the run-time dispatch rule refuses to hand it whole to a Sonnet helper
(`scripts/coord/claude-lane-dispatch.mjs`, `COORD_SPINE_PATHS`), regardless of how mechanical the diff looks
or how precisely the acceptance criterion can be stated, and regardless of execution notes. Evidence: plan
1678 passed the litmus (criterion statable, all car gates green) and still cost the coord-spine5 train four
review-fix rounds on lock failure semantics — on these surfaces the load-bearing judgment arrives with the
review findings, after execution, where the litmus cannot see it. Stamp `claude`: it runs orchestrator-held,
on the lane's default Opus 5 executor (the old "Opus after the Fable window" wording is retired, plan 2345;
until 2026-10-06 this gate stamped `fable`, plan 4551).

## Routing table

| State                                                                | Procedure                                                                                                                        |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Lock held, unavailable, expired or result hidden                     | [Lock results](references/locks.md).                                                                                             |
| Legacy review-debt basename (route at the re-check, before dispatch) | [Review-debt close-out](references/exceptions.md#legacy-review-debt).                                                            |
| Stale verdict, design escalation, or fog                             | [Escalation](references/helper.md#escalation) and [applying escalations](references/exceptions.md#apply-an-escalation).          |
| Waiting on another plan, operator, date or trip                      | [Choose the route](references/helper.md#choose-the-route), then follow the move tool's lane-entry instructions.                  |
| Multi-plan pass with the operator present                            | See point 4 before step 1 and step 3b. For a board pass, also see [board-pass](../board-pass/SKILL.md)'s in-session instruction. |
| Cloud denial, browser rung or split capture                          | [Cloud rubric](references/cloud.md).                                                                                             |
| Stamp refusal for a missing or incomplete verdict                    | [Write the verdict before stamping](references/verdict.md#prepare-the-body), then rerun the stamp.                               |
| Other stamp refusal, script fallback or provenance lookup            | [Applying the verdict](references/verdict.md).                                                                                   |

Batch a standalone backlog of five or more stubs. Use one helper per selected plan under the dispatch rules above. A spec pass needs the repo open.

[Spec-pass history](../../../docs/runbooks/history/spec-pass-skill.md). <!-- dangling-ok: the kit does not ship docs/runbooks -->
