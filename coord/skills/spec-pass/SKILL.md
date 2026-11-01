---
name: spec-pass
description: Use when promoting a plan stub toward ready/executable, when sweeping a plan board for unreviewed stubs, or when deciding which model a plan's execution needs. Requires a high-reasoning model (Fable/Opus) — never run on the drain/executor model.
---

# Spec Pass

**Current plan reads:** use `node scripts/plan-store-ref.mjs list --repo <checkout>`
(or `read <id-or-exact-path> --repo <checkout>`) and the read-only renderers below.
The returned snapshot owns current lifecycle/body and board state; the familiar
plan folders and board file are rendered views. Never substitute their tracked or
on-disk copies after an authority fault. Explicit historical Git/source evidence
keeps its specified commit. Continue using the existing writer commands for edits.

## Overview

The heavy-model challenge pass that turns an executor-minted stub into a plan a cheaper model can execute — or stamps that it can't be. The product is a **verdict**, not polished prose. **Mis-framing, not missing detail, is the expensive failure**: most stubs are minted mid-execution of something else by whatever model was executing, so assume framing debt.

**Shared stamp authority (plan 1373 D3).** This skill's stamp step (step 4 below) is the single
authority for `stage`/`execModel`/`specReview` verdicts — `board-pass` Phase 2 calls the SAME authority
for any plan the operator wants re-verdicted mid-sweep, rather than re-implementing the stamp logic
itself. Standalone spec-pass survives because applying the exit test to one fresh mint, with no full
board sweep, is a real, cheap use on its own.

**Routing out of `pending-approval/` (plan 1371).** Since plan 1371, every fresh mint rests in
`pending-approval/` until this pass stamps it. When step 4 stamps `stage: specced`, that stamp is also
the plan's exit from `pending-approval/` — route it in the same pass to `ready/` (the normal case) or the
matching `waiting-{blocked,operator,date,trip}/` if the plan is blocked/gated. A plan does not stay in
`pending-approval/` once specced (the folder holds `stage: stub` only) — see the plans-workflow runbook's
folder-layout table for the full lifecycle.

Baseline evidence (2026-07-02, 2× Sonnet incl. a pressured batch-sweep run): models verify stub claims against the repo natively once a review is asked for. This skill's load-bearing content is therefore what a reviewer cannot invent — the verdict **stamps** (step 4), the **execModel litmus**, and the **cross-plan sweep** (step 5). The rest is a checklist, not a discipline lecture.

Never add, stamp or propose a push-, land- or deploy-time step that can stop on a test result or a wall clock on this pass's own judgment: that needs the operator's yes for that step, by plan (the project `CLAUDE.md`, operator ruling 2026-10-26, plan 5282). An old plan may still carry the retired land-gate stamp; readers ignore it.

## Procedure (per plan)

> **Concurrent spec-passes are UNDETECTED — check before you fan out.** There is no per-plan lock for spec-review. Execution claims take a claim ref (`refs/heads/coord/claims/<id>` since plan 3756); a spec-pass takes nothing. `stampFrontmatterAxis` is atomic per push — on a non-ff rejection it freshens onto `origin/master`, re-reads the plan, and re-applies the stamp — but it has **no compare-and-refuse**: it never asks whether the freshened file already carries someone else's verdict, it just writes its own on top. (Contrast `edit-plan --body`, which DOES carry a stale-base fingerprint guard naming `stage`/`specReview` — the stamp path has no equivalent.) So two concurrent spec-passes cannot corrupt the file, but CAN silently overwrite each other's verdict — last writer wins, no warning. The board-wide mutex `refs/heads/coord/spec-sweep-lock` (legacy `refs/coord/spec-sweep-lock` dual-read; `scripts/spec-sweep-lock.mjs`) was, until 2026-09-13, wired only by the scheduled cloud spec-sweep routine and board-pass's own `pending-approval/` phase — added after the 2026-07-20 collision, a ~370k-token 5-verifier fan-out that turned out to be pure confirmation of what the routine had stamped minutes earlier. A standalone `/spec-pass` did NOT take it, and on 2026-09-13 the same shape recurred: a local `/spec-pass` on five fresh stubs found the lock held by the cloud routine, waited for the release before writing anything (so no verdict was overwritten), but had already fanned out five verifiers in parallel with the routine's own reads — the lock stopped the writes, not the duplicated work.
>
> **The rule (operator ruling 2026-09-13, paraphrased: every spec-pass takes the lock before it starts reading, a single plan included): `node scripts/spec-sweep-lock.mjs acquire` is the FIRST action of any spec-pass, before the plan body is read and before any verifier is dispatched.** If the lock is held, wait for its release (poll `node scripts/spec-sweep-lock.mjs status`) and then re-read the plan's frontmatter from `origin/master` — a `specReview` sha that appeared while you waited means the other pass got there first: take its verdict, and re-challenge only where you have a concrete reason (a wrong file, a task already shipped, a weakened decision), never as a routine second opinion. Release with `node scripts/spec-sweep-lock.mjs release` when the last stamp is pushed. The pre-ruling convention (single plan reads freely, only multi-plan sweeps hold the lock) is retired: it de-duplicated writes but not reads, and reads are where the tokens go. A per-plan lock needs no new primitive if it is ever wanted — `acquireLock` already takes a `ref` override, so `--ref refs/heads/coord/spec-review-<id>` (via `coord-refs.mjs`'s `coordRef()`, per plan 3756) reuses the same CAS and stale-takeover semantics. **A hidden or lost acquire result is re-checked with `status`, and a `won:false` immediately after your OWN acquire is answered by re-running `acquire`** (idempotent since plan 4083 — a live lock whose token is your own wins instead of reading as a sibling), never by assuming a sibling and walking away holding the lock for the rest of the TTL.

1. **Verify load-bearing claims against the repo** (absorbed from the retired challenge-plan skill, 2026-07-04 — a check without pasted evidence, command output or file:line, did not happen; if the project keeps a subject wiki, read the plan's subject page IN FULL first and name it in the verdict):

   | #   | Check                  | How                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
   | --- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | C1  | Premises still true    | Extract the plan's factual claims — files, symbols, line refs, "X is not yet done", AND the semantic assertions attached to them — verify each at its cited location against fetched `origin/master`. Matching the quoted value at the quoted line is HALF a check; the sentence around it is a premise too. A plan with a `program:` tag or a child-N-of-M Status line carries a `## Inherited premises` section; verify each line exactly like the plan's own claims, and fail the pass if the section is missing while the parent carries `## Proven mechanisms` |
   | C2  | Not already shipped    | `git log origin/master --oneline --since=<mint-date> -- <file-surface>`; grep `plans/archive/` + recent lands for subsumption                                                                                                                                                                                                                                                                                                                                                                                                                                       |
   | C3  | Dependencies + overlap | Upstream plans landed? Any active plan/board row sharing the file-surface → consolidate/batch candidate                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
   | C4  | Internal consistency   | Contradictions, TBDs, acceptance-vs-steps mismatch; acceptance criteria falsifiable and scoped to what the steps actually touch                                                                                                                                                                                                                                                                                                                                                                                                                                     |
   | C5  | Banners + cost sanity  | SEED-WRITE banner matches what the steps mutate; 💰 forecast plausible; verification steps present where the diff needs them                                                                                                                                                                                                                                                                                                                                                                                                                                        |

   Correct the body in place. A confidently wrong stub survives prose review; it does not survive an open file.

   **`program:` siblings (plan 1840).** If the stub carries a `program: <slug>` frontmatter tag, pull up
   the other plans sharing that value (active AND archived) before finishing C1–C3 — they are the same
   multi-plan mission, so their outcome, prior hypotheses, and archived rationale are load-bearing
   context for this stub's own framing, not just background reading.

   **Inherited premises (plan 3943).** A program child assumes mechanisms it never states — it assumes
   them BECAUSE THE PROGRAM assumed them — so C1, which reads only the plan's own cited claims, never
   sees them. Write them down: the child carries a `## Inherited premises` section, one line per
   mechanism, each naming where in the code it can be verified; the parent program keeps the same list
   under `## Proven mechanisms`, each line naming the plan or commit that proved it. Archiving a parent
   does not delete its premises — the child COPIES them at mint time (the re-spec sitting that mints
   children writes them), so the list survives the parent. `lint-plan-index.mjs` enforces the section's
   presence for a `program:` child in `ready/`; the child-N-of-M prose form is yours to catch, since a
   lint cannot key on a free-prose Status line. Motivating case: plan 3858 passed a real spec-pass (53
   cited steps verified, three premises corrected) and still missed the fatal one — an apply-side hold
   never reaches a judge in any pass, an assumption of the archived parent 3796, which cost 405 correct
   prices on 189 records and an operator ruling.

2. **Challenge the framing.** What else explains the symptom? Is this a row-level patch where a structural fix is due? Does an existing plan/runbook already decide this? (Re-challenge mode: the same pass can be re-run on an already-`specced` plan on suspicion or staleness — it may downgrade the plan to stub or flag it as a close candidate.)
3. **Write acceptance criteria** precise enough that a cheaper executor cannot drift: verifiable outcomes, not activities.
   3b. **Make the front-loadable calls NOW — the exit test (operator 2026-07-03).** Ask: "could a Sonnet session execute this without making a judgment call on a correctness-critical surface?" If no but the calls can be made at spec time, make them, as an `## Execution notes for the drain` section pinning (a) **placement** — where in the existing flow each change goes (the classic slip: correct code outside a retry/mutate seam), (b) the **failure modes** that placement avoids, (c) a **do-not-touch** list, (d) a **test-harness pointer**. Write the notes whenever the answer is yes: that is what earns the run-time `whole-plan-worker` verdict (one cheap Sonnet worker may take the whole plan; `scripts/coord/claude-lane-dispatch.mjs`). Contract + worked example (plan 1362 E1–E5): the project `docs/coord/plan-lanes.md` § Executor lanes and model allocation. If a front-loadable call needs OPERATOR judgment (not repo facts) and the operator is in-session, asking is MANDATORY, not optional: extract it now with a `/grilling`-style micro-interview — group a plan's open questions into ONE question set (each question carrying a recommended answer) rather than many single-question round trips — and pin the answers in the Execution notes. Never route a plan to `waiting-operator/` without having asked first; that park is ONLY for when the operator is absent or explicitly defers.
   **The carrier question (plan 3943).** The exit test gains one more question, asked whenever a plan
   moves a decision OUT of deterministic code or out of a prompt and INTO a judge seat: **which seat
   receives the undecided value, and in which pass does a judge sentence it?** Verify the answer, never
   assert it, against three things: the **wire schemas** (can the field be absent — an extractor/shaper
   enum with no null member cannot carry "undecided"), the **merge-blocking set** (`assembly.py` — does
   leaving the axis unset fuse two real rows), and the **phase order** in `run-batch.py` (does a hold at
   that stage actually reach `_update_oracle_held_rows`, or is it stamped after the judge seat has
   already run). A plan that cannot answer is not a hold plan: it is a code-first plan or a keep, and
   the pass says which. Plan 3941's T0/T0b tables are the worked example and the first data. Motivating
   case: plan 3865 rewrote 23 prompt rules to "capture the construct, leave the axis for the judges" and
   all 23 were reverted, because `pricing_mode`, `service`, `time_window` and `home_visit.offering` are
   required closed enums with no null member. Its executor's own closing line: establish that the axis
   can carry "undecided" end to end BEFORE moving the decision.
   **Grill-escalation triggers (operator 2026-07-16, seventeenth board-pass).** Upgrade the one-shot grouped question set to a full `/grilling` interview (one question at a time, each with a recommended answer, every resolved answer folded into the plan body as you go) when ANY of these holds:
   - **(a) Verification REFUTES a load-bearing premise that came from the operator's own observation.** The stub's frame may encode a misunderstanding only an interview can surface — no repo check reaches it. Evidence: plan 1905 — the operator believed AniCura published an akut time band; that belief surfaced (and reversed the design) at interview question 3, after every file:line premise check had already run.
   - **(b) The verdict pins USER-FACING claim semantics** — labels, time spans, suppression rules, anything where the surface asserts a fact to users — and the plausible recommended default would assert something we cannot verify. Evidence: 1905 again — clipping window ends to Google-Places hours looked reasonable and was wrong; the interview produced the safer open-start "efter X" scheme.
   - **(c) The operator asks for it** (any "grill me" phrasing).
     Cost is a few extra question turns; skipping it on a trigger-(a)/(b) plan risks stamping a spec that ships a confident wrong default (the 1905 pre-grill spec would have).
     **Sessions decide tech-design and scope forks themselves — only the fixed operator-axis list may still park (operator ruling 2026-09-20, plan 4069).** Before writing anything into `## Grill questions`, ask whether the question is actually a technical-design choice or plan-scope bureaucracy (split / fold / which lane / which model / file a follow-up or not) — the operator does not want those brought to them. Pick the recommended option, write it under a `## Session decisions` section in the plan body (the option chosen, one line why), and proceed; never park it. A question survives to `## Grill questions` only when it names one of: `product` (what users see), `policy` (a rule/default for a repeated ambiguity, a taxonomy boundary, legal/privacy posture), `money` (cash above the drain's spend ceiling), `access` (credentials/accounts/dashboards/a physical operator action), or `data-ruling` (a seed-row edit under the hand-edit ban, a dossier sign-off) — tag it accordingly, e.g. ``1. `[axis: policy]` **Which default applies?**`` (`move-plan.mjs`'s entry gate fail-refuses an untagged or unrecognised-tag question). Bundle a single genuine taste/policy question together with its session-decidable sub-questions as ONE parked question, answering the sub-questions yourself.

     **Park-don't-ask when the operator is NOT in-session, or when this pass is one plan in a sweep (plan 2034).** The "asking is MANDATORY" rule above governs the in-session, single-plan case for a genuinely operator-only (axis-tagged) question. Inside an autonomous or batched pass it inverts: **never ask inline** — a 10-plan board-pass must not block on question one. Write the open questions into a `## Grill questions` section instead — since plan 4069 session decision S1, a NUMBERED LIST ONLY: each item opens with `N. ` immediately followed by its `[axis: <tag>]` marker, and the context-to-answer-cold plus your recommended answer goes INDENTED underneath that same item (you have full context loaded now and will not weeks later) — nothing else (a bullet, a bold line, a bare unindented sentence) belongs in the section. Then `node scripts/move-plan.mjs <id> waiting-grill` and move to the next plan. `--blocked-by` is optional for that lane; the entry guard requires the questions section to be non-empty, numbered-list-shaped, AND every item tagged. The operator empties the lane in a batched `/grill-lane` sitting, which records `## Operator rulings` and routes each plan out. Choosing between the lanes (R1): a reply that is a go/no-go on an already-specified action → `waiting-operator/` (`--blocked-by` carrying one `[axis: <tag>]` from `product|policy|money|access|data-ruling|hold`); a reply that is _content_ which must land in the body before execution can be specified, and fits one of the axes above → `waiting-grill/`. A single design fork that fits no axis is a session decision (`## Session decisions`), not a park at all.
     **Data-first operator questions are STILL front-loadable (operator directive 2026-08-01, plan 2689).** When the operator's call depends on data that does not exist yet but is a cheap READ-ONLY computation (an impact count, a corpus table, a row diff), compute it IN THIS PASS — inline or via a read-only dispatch — then ask (in-session) or park in `waiting-grill/`/`waiting-operator/` with the computed table pasted into the question. Do NOT stamp `loop: hitl` and route to `ready/` on the reasoning "computing the input is the plan's own first work item" — that parks an un-drainable plan in the drain lane and defers a front-loadable exchange to a mid-run block (the 2689 mis-route this rule exists to kill). `hitl` is reserved for exchanges whose input genuinely depends on mid-IMPLEMENTATION state no upfront computation can produce.

4. **Stamp the verdict** in frontmatter. **The stamp refuses a body with no `## Spec-pass verdict` section (plan 3943); write the verdict BEFORE stamping, in the edit-plan step.** The section must name each check `C1`–`C5` with a `PASS`/`FAIL`/`PARTIAL` tag on its line, plus an execModel **litmus** line and an **exit test** line — `findPromotionBlockers()` checks those tokens mechanically, before anything is written, and nothing semantic. `--spec-review exempt-mechanical` is exempt (no judgment pass happened, so there is no verdict). The companion refusal is at pickup: a plan stamped `specReviewBy: undeclared` can no longer be claimed or drained, so the `--provenance` lookup below is not optional paperwork.
   - `stage: specced` + `specReview: <sha>` (pin to the sha you verified against; far drift downgrades it back to pending) + `specReviewBy: <model>/<effort>` via the stamp tool's `--provenance` flag (plan 3004) — declare the model and reasoning effort THIS session is running, from your own knowledge of your config (e.g. `fable-5/xhigh`; effort is one of `low|medium|high|xhigh|max`). It is a labeled SELF-REPORT, never harvested or inferred — and "not stated in my context" is NOT "unknowable" (operator correction 2026-08-11, plan-3118 pass): the effort tier is IN your config — read `effortLevel` from the session's own config dir `settings.json` (`$CLAUDE_CONFIG_DIR/settings.json`, e.g. `<home>\.claude-acct-b\settings.json`; the operator's statusline displays the same value, so they can confirm it live). Look it up BEFORE stamping; only if that lookup genuinely fails (or a mid-session effort override makes it uncertain — then ask the operator, who sees it in the statusline) omit the flag and let the tool stamp `specReviewBy: undeclared` rather than guessing (a wrong guess recorded as truth is the dishonesty the field exists to end). Never pass it with `--spec-review exempt-mechanical` — no judgment pass happened, so there is nothing to attribute (the tool refuses, and stamps no `specReviewBy` at all there).
   - **`execModel`** — choose a lane under [Model allocation & spec-pass](../../../docs/runbooks/plans-workflow.md#model-allocation--spec-pass-plan-1292). Read [KNOWN_EXEC_LANES](../../../scripts/coord/exec-model-default-lib.mjs) and [exec-model-default.json](../../../scripts/exec-model-default.json) `defaultLane` before stamping; do not maintain a lane/default/model roster here. Archived plans are never re-stamped; live plans carry `claude` or `sol`, with `sonnet`/`fable` retired (plan 5390). Preserve environment eligibility, the coord-spine refusal and the per-member batch dispatch rule in that owner. When the toggle names the Claude lane, `sol` is stamped only on an explicit operator instruction for that plan. Record why a higher model tier is necessary rather than silently escalating.
   - **Consume the dispatch verdict.** Front-load every judgment into `## Execution notes for the drain` when possible: with no coord-spine path this earns `whole-plan-worker`; otherwise `orchestrator-held`. Read the [thin-orchestrator doctrine](../batch-train/references/thin-orchestrator.md) and record the dispatch shape. Bulk-item workers follow the workflow's explicit pin, calibration and heavier-model justification requirements.
   - `loop: hitl | afk` (plan 1668, adopted from wayfinder) — stamped alongside `execModel`, but a **separate axis** from it AND from any `waiting-*` routing: does executing this plan — resolving the open questions that remain mid-run — need the operator LIVE? `afk` = an agent can drive it end-to-end; `hitl` = some step only resolves through a live operator exchange, and **the agent never role-plays the operator's side of it** (wayfinder's hard rule). Orthogonality check before stamping: a plan can be `afk` yet parked in `waiting-operator/` (approval-blocked, execution agent-drivable), and `hitl` yet fully unblocked. Consumers: `/unblock-lane` walks `loop: hitl` plans wherever they rest; batch eligibility excludes them (`batch-train/references/share-a-land.md`). Stamp forward from adoption — no backfill; an absent key means unstamped-legacy, not `afk`.
   - `bulkShaped: true` (plan 1753) — optional boolean, stamped ONLY on a Claude-lane plan whose work is N-independent-items shaped (batch/sweep/per-record/drain-the-queue), so the bulk zero-dispatch tripwire hook trips on the structured signal instead of a keyword-prose guess. Only ever written as `true` (absence is the only other state; no `false` stamping, no counts). Forward-only, no backfill; absent ⇒ the hook falls through to its keyword heuristic. A mint may set it when the shape is already known.
   - `cloudExec: true | false` (plans 1781/1796) — the UNATTENDED-CLOUD-safety axis, separate from `execModel` (reasoning cost) and `loop` (operator-liveness). Stamp it alongside the verdict via `node scripts/stamp-cloud-exec.mjs <id> true [--env …]`. **The DEFAULT is `true` (operator ruling 2026-08-02): cloud-ineligibility must be PROVEN, not presumed.** `... false --reason "<why>"` is the exception and must cite a numbered reason from the runbook rubric with concrete evidence — "needs Playwright/a browser" routes an env rung (webkit-first check), "not proven in the cloud" is never a reason, and when unsure stamp `true` with the most capable plausible env rung (a wrong `true` fails fast in the drain; a wrong `false` silently exiles the plan local forever). Two RETIRED false-reasons — never stamp false on them alone: **seed writes** (a 🟥 banner — exclusion LIFTED by operator ruling 2026-07-14: the scoped landing mutex covers a cloud 🟥 land like any other) and **`claude -p` fan-outs / multi-account usage-spreading** (operator ruling 2026-07-30: a cloud session runs its seats as subagents on its own account; usage-spreading is not a cloud-safety consideration — only a genuinely local credential or input dependency counts). Judge the WORK the steps perform, never keyword mentions in prose (the Gap-2 grep mis-fire the axis exists to kill). Stamp at verdict time whatever the route — the tool refuses only `in-progress/`/`archive/` — so a later objective promotion to `ready/` finds the stamp already present. Absent ⇒ never cloud-picked (`queue-drain.mjs --cloud` excludes it); a missed stamp only defers the plan to a local drain. **A plan whose declared file surface includes `.claude/**`is`cloudExec: false`by construction** (plan 2965), EXCEPT a surface exclusively under`.claude/workflows/**`whose execution notes route every edit through`node scripts/apply-workflow-file.mjs`(operator ruling 2026-08-08,`.claude/workflows/**`only — hooks/settings/commands stay hard-excluded). The old "repo-tracked, so the`.claude/`gate is overridden" banner reasoning is RETIRED: tracked-ness answers whether a land can happen, not whether an UNATTENDED session can execute the write — plan 2957's freeze on a plain`Edit`of a tracked`.claude/workflows/sonnet-review.js`is the proof. Axis semantics: the project`docs/coord/cloud-drains.md` § The autonomy axis.
   - **UI plans need a browser rung** (plan 4219): a plan whose declared file surface touches a feature-recipe-watched path (`node scripts/feature-recipes.mjs --files <paths>` names a recipe) runs the live check before it lands, which drives a real browser against production — stamp `cloudEnv: webkit` or higher, never trusted/absent.
   - `spendClass: code-change | data-pass` (plan 4069) — does the plan CHANGE pipeline code or fix a
     bug (including the rerun that proves the fix), or is its work only a bulk data pass over records
     with no code change behind it? Stamp it alongside the verdict in the frontmatter (via
     `edit-plan.mjs`'s `--body` step). `classifyPlanSpend` in `scripts/coord/drain-run.mjs` reads this key
     FIRST and, once present, it always wins over the `## Tasks`-section path heuristic — the fallback
     for an unstamped plan only. Getting it wrong toward `data-pass` defeats R2's "always asks" rule;
     getting it wrong toward `code-change` hands the plan the full $100 ceiling unasked. See
     `docs/coord/plan-lanes.md` § The two mandatory banners.
   - **`## Files this plan changes`** (plan 4376) — write ONE list of the files the plan creates or
     edits, a bullet per file, one backticked repo-relative path each (`` - `scripts/coord/foo.mjs` ``).
     Draw it from the plan's own placement and tasks, never from its do-not-touch or read-first
     lists. New files count; a folder needs a trailing `/` and at least three path segments; no
     globs. The drain's overlap-in-flight check reads only this list, and `--spec-review` refuses a
     `spendClass: code-change` plan without a valid one (`exempt-mechanical` is exempt). Rules:
     `docs/coord/plan-lanes.md` § Files this plan changes.
   - `evidence: observed-wave | observed-live | observed-measured | operator | latent` (plan 2943) — the evidence-floor class (`docs/coord/plan-lanes.md` § The evidence floor): was this plan's issue OBSERVED (wave output, the live site, a measured corpus/staged-rows run) or operator-commissioned, versus a LATENT finding (review/audit/code-reading "could go wrong", nothing observed wrong)? Stamp it alongside the verdict via `node scripts/stamp-evidence.mjs <id> <value>`. **A `latent` stamp on a product-family plan (category `Pipe`/`DQ`/`App`/`UI`) is refused at `move-plan <id> ready`** — fold it to a line (a domain debt ledger the project keeps for its own edge cases, or `docs/handoff/infra-debt.md` for everything else) instead of routing it out, or re-stamp the class once a fresh observation supports it. `Infra`/`Coord` plans are exempt (their own severity floor governs); `SEO`/`Biz`/`Other` are deliberately ungated for now. No backfill — stamp forward from adoption; an absent key never refuses (the grandfathered pool).
     4b. **Check the NAME while you are stamping (plan 2329).** The stub's `--category` must be one of the
     allowlisted categories, and a country-scoped plan must carry its country token (`se`/`no`/`dk`/`uk`;
     plan names and operator-facing prose say `uk`, never `gb` — `GB` stays only in machine/ISO contexts).
     The mint gate now hard-fails an unknown category on NEW mints, so a mis-named plan reaching this pass
     is legacy: note it in the verdict rather than renaming (forward-only migration). Table + rules: the project
     `docs/coord/plan-lanes.md` § Plan naming.
     4c. **Tool ORDER for applying the verdict (the project; learned the hard way 2026-08-04, plans 2820/2821).**
     The stamp/route tools interlock — run them in exactly this order, and author the body for the
     POST-stamp state BEFORE stamping. **Since plan 3973 (T2), steps 3-5 collapse into ONE command
     and ONE master commit:**
     `node scripts/stamp-exec-model.mjs <id> <lane> --spec-review <sha> --provenance "<model>/<effort>" --cloud-exec <true|false> [--env <cloudEnv>] --move ready|<waiting-state> [--blocked-by "…"]`
     is the DEFAULT way to apply steps 3-5; the single-axis
     commands below (`stamp-cloud-exec.mjs`, `stamp-exec-model.mjs` without `--cloud-exec`/`--move`,
     `move-plan.mjs`) keep working unchanged and are the fallback when a step needs machinery the
     combined form does not carry (a `false` cloud-exec's `.claude/`/`.husky/` gate override flags,
     `--repos`, or a move target other than `ready`/`waiting-*`). Step 1 (the body edit) still runs
     first and separately either way — the combined form folds only the STAMP+ROUTE steps.
     1. `edit-plan.mjs <id> --body <file>` — ALL body prose (rulings, execution notes, task ticks) goes
        in FIRST, while `stage:` is still `stub`. Do NOT put `stage`/`specReview`/`execModel` in this
        frontmatter — `stamp-exec-model.mjs` owns them, and the board write-gate REFUSES any edit-plan
        write that would leave a specced plan resting in `pending-approval/`. `--base-sha` is
        **REQUIRED** for `--body`. Capture it AT READ TIME: run
        `node scripts/plan-store-ref.mjs read <id> --raw > <file>` and record the `baseSha`
        it prints on stderr. Author from exactly those raw bytes. Pass `--base-sha <baseSha>`; the pinned plans-ref commit `sha` and
        `records/<id>.json` blob SHA are also accepted. Never recapture the base just before
        writing: that recreates the auto-capture blind spot. Omitting the flag exits 2
        with a teaching message.
     2. Body-authoring rules the LATER steps depend on (add these to check C5): the `**Status:**` line
        must not lead with the token `STUB` (the plan-2587 prose-vs-stamp check compares it against the
        frontmatter after stamping), and the body must carry an H1 plus BOTH banners (🟥/🟩 SEED-WRITE,
        💰) — `move-plan.mjs` anchors the `**Blocked-by:**` header on the banner block and hard-fails
        without it. A mid-execution mint often lacks all three. **Since plan 2892 the TOOLING enforces
        this rather than leaving it to your care:** step 3 refuses BEFORE it writes anything when a
        banner is missing or unparseable (the plan stays `stage: stub`, so step 1 still works and the
        refusal's fix menu is executable), and it rewrites a STUB-leading `**Status:**` token to the
        specced form itself. Author the body right anyway — a refusal still costs you a round-trip.
     3. `stamp-cloud-exec.mjs <id> …` — BEFORE the exec-model stamp, while `stage:` is still `stub`
        (legal: the tool resolves plans in `pending-approval/`, `ready/`, and every `waiting-*/` lane —
        it refuses only `in-progress/`/`archive/`). Its `.claude/`-path scanner fires on prose MENTIONS
        too; a mention-only hit re-runs with `--claude-dir-ok "<why>"`. **Why this is NOT a tail step
        (2026-08-08, plans 2874/2964):** the objective promoters into `ready/` — done-worktree's
        close-out promoter and board-pass promotions — stamp NOTHING, so a verdict that routes to a
        waiting lane with the cloud stamp left "for later" surfaces in `ready/` cloud-invisible when
        its blocker lands, and nothing downstream warns. Stamping before the route means every exit
        (ready or waiting) already carries the verdict. This supersedes the old post-move step-5
        placement (the retired "2812 precedent").
     4. `stamp-exec-model.mjs <id> <claude|sol> --spec-review <sha> --provenance "<model>/<effort>"`
        — the stamp authority: writes `stage: specced` + `specReview` + `specReviewBy` + `execModel`,
        completes the `**Status:**` prose in one hook-free push. Executor lane lives in frontmatter
        only; a stamp never renames a file or branch. New plans have no lane marker; existing
        marked names stay valid, nothing reads lane from a name, and `/ready-plans` is the lane view.
        This legitimately creates a TRANSIENT specced-in-`pending-approval/` state.
        Omitting `--provenance` WARNs and stamps `specReviewBy: undeclared` (see step 4's stamp list).
        **The combined `--spec-review … --move ready` form now REFUSES outright without
        `--provenance` (plan 4202):** the `--move` preflight judges the PROJECTED body against the
        SAME shared gate `move-plan.mjs`'s own ready/ promotion uses, and that gate now also catches
        `specReviewBy: undeclared` — so step 4 and step 5 folded into one call is refused, not merely
        WARNed, unless `--provenance` is given (a bare stamp with no `--move` still writes
        `undeclared` and the plan simply rests unpromoted in `pending-approval/`).
     5. `move-plan.mjs <id> ready|<waiting-state> [--blocked-by "…"]` — (a `waiting-blocked` park's `--blocked-by` must name a blocking PLAN by number, plan 4357 — mint one first with `next-plan-id.mjs claim` if only a condition exists) — IMMEDIATELY after; the transient
        state is legal only between these two commands.

     When a plan waits only on other plans, route it to `waiting-blocked/` with their ids. Never
     write "return to waiting-operator for a separate go after X lands" or "prerequisite lands
     never supply execution approval". The land releases it without a second go (operator
     2026-10-05); the only automatic post-land hold is a cloud plan over the configured spend
     ceiling on either forecast axis, parked with `[axis: money]`.

     **The deadlock this order avoids — now closed in the tooling (plan 2892).** Historically, once
     `stage: specced` was stamped, a body defect from step 2 (STUB-leading Status prose, or a missing
     banner) wedged BOTH tools — edit-plan refusing on specced-in-pending residency, move-plan refusing
     on the prose/anchor — with each tool's fix menu prescribing the other. It fired at least 7 times
     across 2026-07-30..08-04, and recovery was hand-rolled (BOARD_GUARD_OVERRIDE hand-move +
     `build-index.mjs` resync + a `--no-verify` push past the coord-trailer lint). Two fixes retired it:
     the stamp validates the whole promotable state before writing (step 4 above), and
     `board-write-gate.mjs` now ADMITS any write whose post-state violation set is a strict subset of
     its pre-state set — so stacked violations can be cleared one at a time, in any order, by ordinary
     `edit-plan` / `move-plan` calls. The ORDER above is still the right one to follow: it avoids the
     round-trips, and `BOARD_GUARD_OVERRIDE=1` remains the documented last resort for anything neither
     fix reaches.

5. **Batch mode only:** look ACROSS plans — folds (same files/subsystem), duplicates, contradictions, priority inversions, **and execution-batch candidates**. Apply **the share-a-land criterion** — see `batch-train/references/share-a-land.md` for the full three-outcome test and eligibility rules (2–5 members, all `stage: specced`, known batchable member lanes (all-Sol and mixed allowed) — homogeneous seed-write mutex class); don't restate it here. This cross-plan view is the one thing a just-in-time single-plan pass cannot see. (Two senses of "batch" now coexist in this skill: _this_ batch mode is spec-pass reviewing many stubs in one sweep; an _execution batch_ is plans later running together in one worktree/land via `batch-train` — don't conflate them.)

6. **Routing-time batch step — EVERY pass that readies a plan, single-plan passes included.** Fires whenever this pass runs `move-plan <id> ready` / `stamp-exec-model --move ready` (batch mode's step 5 above is the cross-plan READ of a sweep; this step is the SAVE, and it does not depend on batch mode). After the move:
   1. `git fetch origin`, then take as input the WHOLE current `ready/` pool on `origin/master` plus the plans this pass just readied — never only the plans this pass touched (a partner already sitting in `ready/` is the usual case).
   2. List the pool with `node scripts/batches-view.mjs` (its "Ready plans by category" section prints every `ready/` plan with lane, and its roster section shows existing batch folders); read each candidate's frontmatter (`execModel`, `loop`, `cloudExec`, `cloudEnv`) and 🟩/🟥 banner for what the view does not print. No new helper is needed.
   3. Apply the share-a-land test in `batch-train/references/share-a-land.md` (cite it, don't restate it) to the pool, including against existing `proposed` folders.
   4. Persist the result by following `batch-train/references/persist-batches.md`: a `proposed` batch folder, an enlarged existing one, or a README "Not batched" reason line for each readied plan with no partner.
   5. The pass report names every batch created or changed (members, lane, per-member `execModel`, banner reasons) so the operator can veto.

   The hourly cloud spec-sweep routine does not read this skill (its prompt is operator-managed), so this step reaches local `/spec-pass` and `/board-pass` only unless the same step is pasted into that routine prompt.

## The execModel litmus test

Can the acceptance criterion be stated precisely NOW, before contact with the data? **Yes → front-loadable.** The criterion itself gets discovered during the work → **interleaved.**

**Default-lane history — plans 3461/3617/3656:** Sol was the default from 2026-08-26 to 2026-09-01, the Claude lane from 2026-09-01 to 2026-09-03, and Sol was restored on 2026-09-03. These dates explain the old text; the toggle alone supplies today's default.

**This litmus defers to the executor-lane toggle.** Read [exec-model-default.json](../../../scripts/exec-model-default.json) `defaultLane` with `node scripts/exec-model-default.mjs`, then apply [Model allocation & spec-pass](../../../docs/runbooks/plans-workflow.md#model-allocation--spec-pass-plan-1292). When the toggle names the Claude lane, stamp `claude` for both shapes; `sol` is then stamped only on an explicit operator instruction for that plan, never elected by this litmus and never inferred from a plan looking Sol-shaped. The answer decides whether to write `## Execution notes for the drain`, not a new model roster. Preserve eligibility, the coord-spine hard gate and the recorded batch exception when choosing the stamp.

Phrases in a plan body that predict interleaved judgment (no execution notes; orchestrator-held): "decide with the file open", "do not blind-fold", "needs corpus validation", "naive version proven wrong", concurrency/race semantics, large cross-cutting migration.

**Environment is still a real constraint on `sol`, whenever the operator does elect it.** Codex transport is reachable local and on full-egress cloud (`SOL_FULL_EGRESS_CLOUD_SUPPORTED`, clear since plan 3380); trusted/limited-egress cloud has no route to `api.openai.com` and is a permanent refusal — a plan confined to that environment cannot be `sol` at all, so record `claude` with that reason. The coord-spine hard gate below is the other standing exclusion.

**Batch candidacy preserves member stamps.** All-Sol and mixed Claude/Sol trains use the same share-a-land composition test. The small-🟩 execution-notes class includes either lane; do not trade a Sol stamp for batch admission. Resolve each member’s canonical lane first: Sol rides a fresh pinned Opus car using `pickup-plan` § 8.7; Claude follows its existing dispatch verdict. Environment and coord-spine exclusions still apply.

**Hard gate — coord mutex/write-spine surfaces (plan 1704).** A plan whose steps touch the project's coord lock or write-spine scripts (the project: `scripts/coord/battery-lock.mjs`, `scripts/coord/excl-lock.mjs`, `scripts/coord/coord-edit.mjs` — or extract/move their logic) is NEVER elected for `sol`, and on the Claude lane the run-time dispatch rule refuses to hand it whole to a Sonnet helper (`scripts/coord/claude-lane-dispatch.mjs`, `COORD_SPINE_PATHS`), regardless of how mechanical the diff looks or how precisely the acceptance criterion can be stated, and regardless of execution notes. Evidence: plan 1678 passed the litmus (criterion statable, all car gates green) and still cost the coord-spine5 train four review-fix rounds on lock failure semantics — on these surfaces the load-bearing judgment arrives with the review findings, after execution, where the litmus cannot see it. Stamp `claude`: it runs orchestrator-held, on the lane's default Opus 5 executor (the old "Opus after the Fable window" wording is retired, plan 2345; until 2026-10-06 this gate stamped `fable`, plan 4551).

## Escalation — when a stub is superpowers-worthy (do NOT stamp)

This pass is the default for every stub; the full superpowers ceremony (brainstorming → writing-plans) is the exception. The discriminator is **who is the oracle for what's still open**:

| Oracle for the open questions                                                                                                             | Verdict                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ----------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The repo — premises, placement, existing patterns                                                                                         | Verify + stamp (steps 1–4 as usual)                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Execution contact — the criterion's details get discovered in the work                                                                    | Stamp `claude` with no execution notes: settled frame, interleaved judgment, orchestrator-held                                                                                                                                                                                                                                                                                                                                                                        |
| The operator, 1–2 bounded calls                                                                                                           | Step 3b micro-interview, then stamp                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| The operator, entangled intent / architecture / product-shape questions — or the stub is an epic needing decomposition into several plans | **No stamp.** Leave `stage: stub`, route to `waiting-operator/` with an `unblock:` marker naming a brainstorming session                                                                                                                                                                                                                                                                                                                                              |
| Nobody yet — the question itself can't be phrased precisely (not merely blocked: genuinely un-phrasable until something else is learned)  | **No stamp. Demote to fog** (plan 1668): append the underlying question as a patch to `docs/superpowers/plans/FOG.md` § "Not yet specified" (via `coord-edit.mjs`), then archive the stub and flip its stamped status to `🌫️ DEMOTED TO FOG — see FOG.md` (`move-plan <id> archive` + `edit-plan.mjs`, the fold-procedure step-4 pattern). Don't pre-slice the fog patch to mirror the stub's structure — board-pass's fog sweep decides what it graduates into later |

Secondary escalators — any one bumps a clean-looking stub up a rung: a one-way door (new schema axis, data-model change, public URL structure), a new subsystem or cross-cutting migration, visual/UX shape questions. The in-pass tell: step 2's framing challenge stops feeling like _verifying_ and starts feeling like _designing_ — the moment you are inventing the design rather than checking it, stop stamping and escalate. Full three-line triage gate: the `plan-triage` skill.

## Common mistakes

- Polishing prose instead of verifying claims — the exact failure mode this pass exists to catch.
- Reviewing the plan _text_ only; the pass is worthless without the repo open.
- Writing `## Execution notes for the drain` because the plan is _detailed_ — detail ≠ front-loaded judgment.
- Stamping a stub whose open questions are operator-intent or design-shape — the Claude lane means judgment interleaved with _execution_, not unresolved design; that stub escalates (see Escalation above).
- Doing per-plan passes when ≥5 stubs are pending — batch it; the cross-plan folds pay for the sweep.
