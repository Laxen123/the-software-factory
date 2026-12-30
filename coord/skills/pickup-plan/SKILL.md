---
name: pickup-plan
description: Use when asked to pick up, start, execute, or resume a written plan. Acquires the atomic claim before work, cuts an isolated worktree, and records the outcome for pause or landing.
---

# pickup-plan — claim a plan, work in isolation, close the loop

## When to use

Use for an authorized written plan in a shared repo. For an unwritten plan, use [author-plan](../author-plan/SKILL.md). Follow the project's handbook for one-shot fixes.

A repo without `scripts/claim-plan.mjs` follows its own `CLAUDE.md` for pickup.

## Steps

### FIRST ACTION — rename this chat to `<plan-id>`, before anything else

Follow [the rename step](../rename-session-step.md) before Git commands or reading the plan body. If the ID is unknown, identify it first and rename immediately. The rename procedure owns the clipboard fallback and when to skip renaming.

### 1. Identify the plan

Use `node scripts/plan-store-ref.mjs list --repo <checkout>` to find plans and their lanes (file names and folders,
archived plans included, no plan text), and
`node scripts/plan-store-ref.mjs read <id-or-exact-path> --repo <checkout>` for the authoritative body.
Match a named plan across active lanes. Start with the most recent partial match and ask if several are plausible.
If unnamed, show active plans with their lanes so the operator can pick.

Read the plan top-to-bottom before claiming. Note what ships, cost and wall time, parallel tracks, dependencies and project markers. Two seed-writing plans may work in parallel and must serialize their merges.
See the routing table for gated lanes.

### 3. Pick the slug and branch name

Kebab-case the basename without `.md`, preserving the plan ID and category prefix or legacy date prefix, and use `worktree-<slug>` for the branch and `.claude/worktrees/<slug>` as the usual directory.
Run step 6 so the cutter checks every live checkout of the branch before reclaiming, and the cutter supplies its actual path on success.
If it says “it was cut under the claim this cut holds,” resume in the checkout it names and continue at step 7.
For any other refusal, surface the named checkout and reason, make no edit, and release or park the claim per “Abandoning the claim, or claim and board disagree” or “A decision arises mid-run” in the routing table (an unattended drain parks per its Escape hatch).

### 0. Acquire the atomic claim lock (ref-CAS)

Before touching a worktree or editing, acquire the claim even if the projection looks like yours. Run the command below.

```bash
node scripts/claim-plan.mjs acquire <plan-id|basename> --slug <slug> --seed-write yes|no
```

Set `--seed-write` from the plan's banner. Require `won:true`. The win mints the session number and projects the claim, moving the plan to `in-progress/`, rendering it ACTIVE and creating the session stub. Follow any executor doctrine the command prints. For a paused resume, prove ownership with `node scripts/claim-plan.mjs status <id>` and `youAreHolder:true`.

### 6. Create the worktree + push the empty branch

Run `node scripts/cut-worktree.mjs <slug>`. The tool fetches the fresh origin tip, cuts from `origin/master` and pushes the empty branch. If origin already holds unlanded work on the plan’s branch, the same command continues that branch by itself and the result says `adopted: true`: read its log and diff before you build. Resolve the returned `worktreePath` against MAIN, check its sparse or dense decision and confirm the checkout with `git worktree list`.

### 7. Work in the worktree by absolute path

Use the absolute worktree path returned by the cutter as the working directory for each command and resolve edits there. A driver-claimed worker enters here using the supplied worktree. Takeover and adoption use the existing checkout or branch where applicable, as routed below.

### 7.5. Checkpoint — was the chat renamed?

If the chat still needs renaming, follow [the rename step](../rename-session-step.md) now, before any install retry.

### 8. Install Node workspace deps if applicable

The cutter installs dependencies in step 4 of `scripts/coord/cut-worktree.mjs`. On a failed install or missing dependencies, run `node scripts/worktree-install.mjs <worktree>`. On MAIN use only `node scripts/install-main.mjs`. Never pass `--ignore-scripts`; keep Husky lifecycle scripts enabled.

### Before the first edit

If the project keeps a subject wiki, locate the relevant pages from the plan's subject or `Read first` line. Read the page head above `<!-- fold -->` and the section you will edit in full. Use the catalog to find the page and verify what was loaded by the hook.

If frontmatter names an epic other than `none`, read its whole file under [the epics directory](../../../docs/superpowers/plans/1.epics/) on master before the first edit, including Goal, Not in this epic and Proven mechanisms. This applies to drain workers and dispatched helpers. Stop and report a contradiction or scope conflict. The epic orchestrator owns edits to the epic file.

### 8.7. `execModel: sol` plans — Sol writes, an Opus session orchestrates

Apply the Claude-lane doctrine with `codex exec` workers. See [the Sol recipe](references/sol-lane.md).

### 9. Do the work — and push after every commit

Execute the plan's steps. If it calls for subagent execution, follow the project's executor rules (the project: `CLAUDE.md` § Plans, specs, landing and § Ownership and approvals) and the plan's own `## Execution notes` section where present. Push after every commit on the worktree branch with `git push origin worktree-<slug>`.

Inspect restored HEAD and staged and unstaged files. Push and review normally. For uncertain recovery, keep both histories and report it. Optional cloud backups never replace pushes or blocked-run reports.

### 10. Write the COMPLETION update on master

Update the existing session entry using [the completion procedure](references/session-entry.md), or follow the drain's hand-back instructions.

### 11. Cleanup → `done-worktree`

When finished, use [done-worktree](../done-worktree/SKILL.md) for the merge, archive, carry-forwards and teardown. A paused worktree stays in place.

## Routing table

| State                                                                                  | Where to go                                                                                                                                                                                                                                                                   |
| -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Opus delegates pickup through the cut                                                  | [Helper pickup](references/helper-pickup.md).                                                                                                                                                                                                                                 |
| Pending approval, waiting, parked, archive, or a stub refusal                          | [Pickup eligibility](references/pickup-eligibility.md).                                                                                                                                                                                                                       |
| Basename misleads, or a foreign plan file appears                                      | [Plan names and projections](references/pickup-eligibility.md#plan-names-and-projections).                                                                                                                                                                                    |
| Claim lost, looks like yours, or belongs to another host                               | Stop on `won:false`. See [Interpreting an acquire result](../../../docs/coord/claims.md#interpreting-an-acquire-result).                                                                                                                                                      |
| Own claim interrupted before projection                                                | See [Atomic ref-CAS plan claims](../../../docs/runbooks/shared-git-safety.md#atomic-ref-cas-plan-claims). <!-- dangling-ok: the kit does not ship docs/runbooks -->                                                                                                           |
| Another holder is dead or paused, or a previous checkout exists                        | Stop and surface it. For a cloud holder inspect its event log via cloud-stalls. See [Atomic ref-CAS plan claims](../../../docs/runbooks/shared-git-safety.md#atomic-ref-cas-plan-claims) for takeover and adoption. <!-- dangling-ok: the kit does not ship docs/runbooks --> |
| Abandoning the claim, or claim and board disagree                                      | See [release and drift](../../../docs/coord/claims.md#interpreting-an-acquire-result).                                                                                                                                                                                        |
| Sparse checkout needs an excluded path                                                 | See [Sparse checkouts as the default](../../../docs/coord/worktrees.md#sparse-checkouts-as-the-default).                                                                                                                                                                      |
| Install fails with a lock error                                                        | Find and stop the stale holder (use the `zombies` skill where available), then retry. On MAIN see [The install lock](../../../docs/coord/worktrees.md#the-install-lock).                                                                                                      |
| Claude-lane work, including an absent or legacy lane stamp                             | Follow the doctrine printed by `acquire`. See [Thin orchestrator](../batch-train/references/thin-orchestrator.md).                                                                                                                                                            |
| A decision arises mid-run                                                              | See [Park visibility](../../../docs/coord/plan-lanes.md#park-visibility) for what to decide in session, how to park and when to release.                                                                                                                                      |
| Cloud work is done and only a local session is needed                                  | Run `node scripts/move-plan.mjs <id> ready --local-leg "<what is left>"`. See [Park visibility](../../../docs/coord/plan-lanes.md#park-visibility).                                                                                                                           |
| Claude Code's permission check refused a step that is already approved or needs no yes | Try no other form and never use an operator lane. Push, then run `node scripts/move-plan.mjs <id> ready --local-leg "<the exact command that is left, and where its approval is written>"`. See [Park visibility](../../../docs/coord/plan-lanes.md#park-visibility).         |

[Pickup-plan history](../../../docs/runbooks/history/pickup-plan-skill.md). <!-- dangling-ok: the kit does not ship docs/runbooks -->
