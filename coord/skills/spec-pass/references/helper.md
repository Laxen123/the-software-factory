# Spec-pass helper

Leave `drafts/` alone. If a plan moved there, report that to the parent and end its review. Resolve technical questions yourself. Never route a plan to drafts.

Check the one plan in your brief at the verified `origin/master` SHA. The main session owns the locks, operator questions, stamps and routes. A native Codex plan helper is read-only and returns proposed edits. Use the brief's scope on every host.

An Astra plan helper on Codex can work alone or assign bounded questions to non-Astra subagents under the [Codex runtime](../../codex-runtime.md#optional-research-by-subagents). Choose the questions, models and efforts as the review develops. Check the cited sources yourself at the pinned revision and resolve conflicting claims. A research result is evidence for your review. You own C1 through C5, the Epic check when applicable, acceptance, litmus, the exit test and the final recommendation. If a necessary claim cannot be verified, report the gap and return the review as incomplete.

## Verify the plan

Run steps 1 to 4 on the single plan. Read its subject wiki page in full first if the project keeps one, and name the page in the verdict. Cite command output or file and line as evidence for each check.

- **C1 premises.** Extract factual claims (files, symbols, references, missing work) and the claims they imply. Verify both the quoted fact and its meaning against fetched `origin/master`. For pipeline claims, use the [pipeline-premise rule](../../../../docs/runbooks/plans-spec-pass.md#spec-pass-procedure). A cited operator decision is a premise too: open the text where it is committed (search by date and subject if it moved) before you repeat it or lean on it, and compare the reach the plan gives it with the reach the text gives it. With no committed text, call it unconfirmed. <!-- dangling-ok: the kit does not ship docs/runbooks -->
- **C2 already shipped.** Run `git log origin/master --oneline --since=<mint-date> -- <file-surface>` and search the archive and recent lands for subsumption.
- **C3 dependencies and overlap.** Confirm upstream lands and find open plans and board rows sharing the surface, including fold and batch candidates. Run `node scripts/epics-view.mjs --files --plan <id>`, read each listed plan's tasks for the shared code files, and propose a `**Blocked-by:**` only for one of the three reasons in [question 14](../../../../docs/runbooks/plans-spec-pass.md#questions-every-spec-pass-asks). A shared file is never a reason, and nothing else makes a plan wait for one. For an epic, also use `node scripts/epics-view.mjs --files`. <!-- dangling-ok: epic view is a project script, and the kit does not ship docs/runbooks -->
- **C4 internal consistency.** Find contradictions, TBDs and acceptance tests mismatched to the actual work. Acceptance must be falsifiable and limited to the plan's steps.
- **C5 banners and cost.** Check the seed-write banner against the mutation, check the forecast for plausibility and check the verification steps against the diff. Author an H1 and both banners (SEED-WRITE with its colored square, and 💰). Keep the Status line from leading with `STUB`. The stamp validates the banners and can complete the Status line.

Correct wrong premises in the body. Apply the project checks applicable to the plan in [Questions every spec pass asks](../../../../docs/runbooks/plans-spec-pass.md#questions-every-spec-pass-asks), including the project checks for daily red-ledger plans and the carrier question. <!-- dangling-ok: the kit does not ship docs/runbooks -->

## Epic check

After C5, give an epic task a separate `Epic check` line tagged `PASS`, `FAIL` or `PARTIAL`. Read the whole epic file under the plan store’s `1.epics/` directory on `origin/master` and run `node scripts/epics-view.mjs <slug>`. <!-- dangling-ok: epic view is a project script -->
Confirm a real, open epic, work serving its Goal and respecting its Not in this epic, the step it delivers, any unlanded prerequisite step, and sibling overlap (same files, same fault, duplicate). Correct a failed check in the body and report what the epic file cannot settle.

Before concluding C1–C3, read the epic's open and archived sibling plans for their outcomes, hypotheses and rationale. Verify every line of the epic's `## Proven mechanisms` that this task leans on like a C1 premise. Name the relied-on lines in the verdict.
Each mechanism names a code location and the plan or commit proving it. If an epic has landed tasks and no recorded mechanisms, report the gap and verify the mechanisms the plan needs against the code on `origin/master`. If a premise cannot be verified, fail C1, correct the body or propose `waiting-blocked/` when another plan must land first.
Verify any old `## Inherited premises` claims and leave that section as written. Ask what a “child N of M” plan assumes from its parent even outside an epic.

## Epic keys and routing

Keep legal `epic:` and `epicStep:` keys. Treat a key the edit tool would refuse or a slug with no epic file as missing; correct it before the stamp and report it. Use existing steps only. If the epic fits and the step is unclear, choose the nearest existing step and report the doubt.
When membership itself is unclear and the plan has no epic key, use `epic: none`. If the epic has no readable steps, leave the step unset, report the gap for the orchestrator and let the normal admission rule decide the route. A stand-alone plan uses `epic: none`.
Write missing keys in the body edit. The [epic admission rule](../../../../docs/coord/plan-lanes.md#epics-and-tasks) owns when a ready move needs them. The stamp and move leave the keys alone.

Report each epic task's keys and lane and any uncertainty. The orchestrator can re-key it later with `edit-plan.mjs --set` in any lane. The spec pass leaves the epic file, goal, proof, steps and legal keys alone and reports needed changes.
Honor a hold the operator set in the epic or plan: propose `waiting-operator/` with `[axis: hold]` and `--unblock decision`.

**A confirmed goal is the go to build** (operator 2026-12-26). When the body records that the operator confirmed the plan's goal, or commissioned the plan, do not park it for a missing "build it". Route it to `ready/` (or the lane its real blocker names) when all three hold:

- its forecast is under the project's spend line on both axes;
- starting it needs none of the acts and choices that keep the operator's own yes ([Grill at spec time](../../../../docs/coord/plan-lanes.md#grill-at-spec-time), steps 1 and 2);
- the operator has not asked to hold it.

Such an act or choice later in the plan is a stop at that point, not a reason to hold the start. A design choice the session made on the way to the confirmed goal goes under `## Session decisions`. When the body records no confirmation of the goal, check the standing approval below. If it does not cover the plan, propose `waiting-operator/` with `[axis: hold]`, and let the question ask for the goal and the go together, so one answer settles both. A session's own note, or a paraphrase the operator has not answered, is not a confirmation.

**Standing approval for a routine repair** (operator 2026-12-26). It exists only where the project's own rules grant it: read `operatorLaneJudge.rules` in `coord.config.json` and the handbook's approvals section. Check it before you propose a start question, an operator lane or `6-yes`, also on an old draft that says nothing about it. The plan then takes the same route as a confirmed goal, under the same three conditions above, when you have verified each of these yourself:

- the fault was observed (a run's output, the live site, a measurement, a report), and you can name where;
- an existing source settles the right result: a written rule, the page the value comes from, an earlier decision;
- the plan changes that fault and nothing else;
- the repair can be undone, and you can say how;
- the whole forecast is under the spend line: all model runs and instruction trials of the plan added up at API prices, with cash counted on its own axis.

Recover a missing fact from its source instead of asking for it. Write the evidence, the source and the project rule under `## Session decisions`, and never write that the operator confirmed a goal they did not confirm. The word "repair" or "fix" in a title proves nothing: a new feature, an unsettled product choice, a fault nobody observed or a result no source settles still needs a confirmed goal. In a project that grants no such approval, the confirmation is still required.

If the plan being routed carries an old `## For the epic's orchestrator` section, incorporate still-valid notes and remove the section in the same body write. Ignore any old reservation of the check for the orchestrator. Do not create that section.
For a stand-alone plan sharing an unfinished goal with other open plans, propose an epic in the report with a slug and member plans. The operator starts it by telling a session to run it.

## Challenge the framing

Mis-framing is the expensive failure, so assume framing debt.

Test other explanations for the symptom. Ask if a structural fix is due, or if an existing plan or runbook decided the design. A re-challenge for suspicion or staleness can recommend downgrading a specced plan to stub or closing it. Apply the escalation table before writing the verdict.

## Acceptance and the exit test

Write falsifiable outcomes with their proof locations under one `## Acceptance` heading, labelled `A1`, `A2` and so on for new acceptance lines. Follow [question 9](../../../../docs/runbooks/plans-spec-pass.md#questions-every-spec-pass-asks) for the forward-only format. <!-- dangling-ok: the kit does not ship docs/runbooks -->
When an acceptance line claims a dry run or replay shows no change, equal output or byte-identical output, run it once read-only and record what it printed. If the pass cannot run it, state that in the acceptance line.

Ask the exit test: “could a Sonnet session execute this without making a judgment call on a correctness-critical surface?” Make every call that can be settled now. When all calls are settled, write `## Execution notes for the drain` with placement in the existing flow, failure modes, a do-not-touch list and the test-harness pointer. Apply the
[dispatch rule](../../../../docs/coord/plan-lanes.md#executor-lanes-and-model-allocation). A plan whose judgment necessarily recurs during execution gets no notes. Apply the [heavy-lane plan-shape exclusions](../../../../docs/runbooks/plans-spec-pass.md#heavy-lane-executor--opus-5-by-default-fable-by-exception), including world-claim work.

<!-- dangling-ok: the kit does not ship docs/runbooks -->

### Questions and grilling

Take [the order](../../../../docs/coord/plan-lanes.md#grill-at-spec-time) first: it says what reaches the operator, what the session decides and which axes may park (2026-12-24, plan 8627). Decide technical design and scope yourself, including splitting, folding, lanes, models and follow-ups. Record the chosen option and one line of rationale under `## Session decisions`. Bundle session-decidable subquestions into the one genuine operator question and answer them yourself.

Before parking a market policy question, apply [Sweden first](../../../../docs/runbooks/plans-spec-pass.md#grill-at-spec-time) and name the real difference if the Swedish rule cannot cover it. <!-- dangling-ok: the kit does not ship docs/runbooks -->

If an operator call needs a cheap read-only computation (impact count, corpus table or row diff), compute it in this pass and attach the result to the question. Keep it in the spec pass rather than making it a ready plan with `loop: hitl`. Reserve that stamp for an exchange whose input genuinely depends on implementation. Helpers make the read-only computation inline and return their recommendation.

For a genuine in-session single-plan call, the main session asks before stamping and pins the answer in the execution notes. Group bounded calls into one set per plan, with recommended answers. Upgrade to full grilling, one recommended question at a time with each answer folded into the body, on any of these triggers:

- **(a)** Verification refutes a load-bearing premise from the operator's own observation. Tell the operator what was found in one line. Ask only when [the order](../../../../docs/coord/plan-lanes.md#grill-at-spec-time) asks the question it raises.
- **(b)** The verdict fixes a user-facing claim (label, time span, suppression rule or other fact), the plausible default cannot be verified and the order asks it. Otherwise it is a session decision.
- **(c)** The operator asks to be grilled.

In an autonomous or batched pass, the spec-pass rule parks without asking inline. In a single-plan interactive pass, park when the operator is absent or defers. A helper always returns the question to the main session.

A question that remains carries its own evidence. The lane-door judge reads the title, the summary, the lane and the question, and nothing under `## Session decisions`. Put the facts that decide it (what was observed, the source, how to undo it, the whole cost, any act that keeps the operator's yes) in the Blocked-by line, or in the indented context of the grill item.

## Choose the route

Use `ready/` for clear, unblocked work. Use the matching waiting lane for a live gate.

A move into `waiting-operator/` or `waiting-grill/` also takes `--why-yours "<why it is the operator's>"`, `--why-you-do "<what the operator does>"` and `--why-then "<what happens then>"`, all three or none. They write the three lines the item opens with ([lane door](../../../../docs/coord/plan-lanes.md#the-lane-door)).

- **Content needed in the body:** propose `waiting-grill/`. Write `## Grill questions` as only a numbered list, each item beginning with its `[axis: <tag>]`. Put context and the recommended answer indented under the item. The main session runs `node scripts/move-plan.mjs <id> waiting-grill --blocked-by "<the question in one line>"` with the three `--why-*` flags. Grilling later records `## Operator rulings` and routes out.
- **Go/no-go on an already specified action:** propose `waiting-operator/` with `node scripts/move-plan.mjs <id> waiting-operator --blocked-by "[axis: <tag>] <why>" --unblock <manual|decision>` and the three `--why-*` flags. Use `hold` only for a pause the operator set, for a goal that is neither confirmed nor covered by standing approval, or for another yes that must come before the first step ([the cloud recipe](cloud.md)). See [Grill at spec time](../../../../docs/coord/plan-lanes.md#grill-at-spec-time) for both-gate ordering and the distinct manual/access route.
- **Another plan must land first:** use `node scripts/move-plan.mjs <id> waiting-blocked --blocked-by "<blocking plan number>: <why>"`. If only a condition exists for this lane, the main session mints the blocking plan first. Release after its land requires no second go, subject to the automatic cloud spend hold on either axis.
- **A date:** use `node scripts/move-plan.mjs <id> waiting-date --blocked-by "YYYY-MM-DD: <why>"` Or supply a line-start `**Trip-date:** YYYY-MM-DD` in the body and run `node scripts/move-plan.mjs <id> waiting-date --blocked-by "<why>"`.
- **An external condition:** write `## Trip-condition` in the body and set `tripCheck:` as described in [waiting-trip](../../../../docs/coord/plan-lanes.md#waiting-trip). Then run `node scripts/move-plan.mjs <id> waiting-trip --blocked-by "<why>"`.

The [lane door](../../../../docs/coord/plan-lanes.md#the-lane-door) owns the fresh independent question judgment and move refusals. Decide any question it finds belongs to the session under `## Session decisions`.

## Write the verdict and propose stamps

Write one `## Spec-pass verdict` section before stamping. Include one line per C1–C5 check tagged `PASS`, `FAIL` or `PARTIAL` with evidence, the Epic check when applicable, an execModel **litmus** line and an **exit test** line. The stamp checks the tokens mechanically. Report the SHA you actually verified. The mechanical exemption carries no judgment verdict.

Allowed body frontmatter changes are `summary`, `spendClass`, `loop`, `epic`, `epicStep`, `liveData` and `runRecords`. Keep the summary about the plan's work. Leave stamp-owned keys for the main session.

- **Cloud.** Propose `cloudExec`, environment, and where false, the reason and rubric numbers using [the cloud recipe](cloud.md) and its runbook.
- **Evidence.** Propose `observed-wave` for wave output, `observed-live` for the live site, `observed-measured` for a measured run, `operator` for operator-commissioned work or `latent` for an unobserved review or audit finding. For a gated latent item apply [the evidence floor](../../../../docs/coord/plan-lanes.md#the-evidence-floor): fold to the applicable debt ledger or propose a fresh observation-backed class. Stamp forward with no backfill.
- **Spend.** Write `spendClass: code-change` for a pipeline code change or bug fix including its proving rerun, or `data-pass` for a bulk record data pass with no underlying code change. The stored key takes precedence over the legacy Tasks heuristic and affects the spend gate. See [The two mandatory banners](../../../../docs/coord/plan-lanes.md#the-two-mandatory-banners). Use canonical spellings. The stamp's refusal names missing or invalid values.
- **A paid AI key.** Plan the work on a subscription. A step that still needs a key writes "paid key" in the cost banner and names the subscription way, or why there is none, and what the whole job costs on the key with every run and retry. At or under the project's small-job line it needs no yes. Above it and with no recorded yes, plan the step so that it waits and the rest goes on; a confirmed goal is not that yes. The rule and how to ask: [A paid AI key](../../../../docs/runbooks/plans-lanes.md#a-paid-ai-key). <!-- dangling-ok: the kit does not ship docs/runbooks -->
- **Loop.** Write `loop: afk` if an agent can execute all remaining work, or `hitl` if execution needs a live operator exchange. Never role-play the operator. It is separate from executor and waiting lanes. Execution batches exclude it; `/unblock-lane` walks only `waiting-operator/` (2026-12-07). Stamp forward only; absent means unstamped.
- **Data folders.** Follow [question 8](../../../../docs/runbooks/plans-spec-pass.md#questions-every-spec-pass-asks) for each new `backend/data/` folder: write `liveData:` or `runRecords:` and the final archive task for run records. <!-- dangling-ok: the kit does not ship docs/runbooks -->
- **Files.** Write one [Files this plan changes](../../../../docs/coord/plan-lanes.md#executor-lanes-and-model-allocation) list. Derive the paths from placement and tasks, including new files. Use one backticked repo-relative path per bullet. Exclude do-not-touch and read-first paths. A folder needs a trailing slash and at least three segments. Use no globs. The view of shared code files (C3) reads this list and code-change requires a valid one, except for the mechanical exemption. Put a file the plan edits only if an investigation says so in an optional `## Files this plan may change` section (it needs a nonempty definite list beside it): that view marks it as possible, dispatch and acceptance count it, and the executor promotes the path to the definite list through `edit-plan` before editing it (plan 8138).

## Lane and dispatch

Can the acceptance criterion be stated precisely now before contact with data? That is front-loadable. If execution discovers the criterion, the judgment is interleaved. Decide with the file open, do not blind-fold, corpus validation, a disproven naive version, race semantics and a large cross-cutting migration are signals of interleaved judgment.

Read `KNOWN_EXEC_LANES` in `scripts/coord/exec-model-default-lib.mjs` and today's toggle with `node scripts/exec-model-default.mjs`. Follow [model allocation](../../../../docs/runbooks/plans-spec-pass.md#model-allocation--spec-pass) and record any necessary higher tier and why. When the toggle names Claude, Sol requires explicit operator instruction for that plan. The litmus sets the notes, not the lane roster. <!-- dangling-ok: the kit does not ship docs/runbooks -->
Sol needs local or full-egress transport. If confined to trusted or limited-egress cloud, propose Claude and give the environment reason. A plan touching, extracting or moving the coordination lock/write-spine logic is Claude and orchestrator-held regardless of apparent mechanics or notes. See the list in `COORD_SPINE_PATHS` in `scripts/coord/claude-lane-dispatch.mjs` and the hard gate in the skill.

With notes and no coord-spine path the dispatch verdict is `whole-plan-worker`, otherwise `orchestrator-held`. Record the dispatch shape under the [thin-orchestrator doctrine](../../batch-train/references/thin-orchestrator.md). Follow the allocation runbook's explicit bulk-worker pins, calibration and heavier-model justification.
Resolve member lanes individually before testing all-Sol and mixed batches under [share a land](../../batch-train/references/share-a-land.md). Either lane may fit the small green-banner execution-notes class. Keep eligible member stamps. A Sol member gets a fresh pinned Opus car under pickup-plan step 8.7. A Claude member follows its dispatch verdict.

## Escalation

Brainstorming then writing-plans is reserved for the questions that need it. Use the ordinary pass for stubs the repo or a bounded interview can settle.

| Who can settle the open question                                                   | Proposal                                                                                                         |
| ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| The repo (premises, placement, existing patterns)                                  | Verify and stamp.                                                                                                |
| Execution contact reveals the details                                              | Use the lane toggle and eligibility rules with no execution notes. Interleaved judgment stays orchestrator-held. |
| The operator, one or two bounded calls                                             | Return recommendations for the step 3b interview, then stamp.                                                    |
| Entangled intent, architecture, product shape, or an epic that needs decomposition | Leave a stub. Propose waiting-operator with an unblock marker naming a brainstorming session.                    |
| Nobody can phrase the question yet                                                 | Propose demotion to fog and archive.                                                                             |

A one-way door (schema axis, data model or public URL structure), new subsystem, cross-cutting migration or visual/UX shape bumps the escalation up a rung. If the framing challenge turns into inventing the design, stop stamping and escalate. See the `plan-triage` skill for its three-line triage rule.

## Edit and return

Read the exact raw plan body with `node scripts/plan-store-ref.mjs read <id> --raw` and keep the printed stderr `baseSha` at read time. Author from those bytes. An authorized writer saves the body to a file without shell expansion of dollar amounts, then passes that SHA to `node scripts/edit-plan.mjs <id> --body <file> --base-sha <sha>`. The pinned plans-ref commit and record blob SHA also work. Do not recapture the base at write time. On Codex the plan helper returns the proposed body and frontmatter edits and the parent performs the write.

Return C1–C5 and the litmus and exit-test lines, the proposed lane and read default, cloud verdict with env or concrete numbered reasons, evidence, spend class, loop, epic keys and Epic check, and proposed route with Blocked-by. Include every operator question with axis and answer recommendation, every visitor or search-engine claim decided in Session decisions, and any newly discovered relation. Give the base SHA and, if authorized to write, the last lines of the edit result. On Codex include the acceptance criteria, proposed edits, actual model and effort, thread ID and agent path, plus any research findings and how you checked them.
