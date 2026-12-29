---
name: done-worktree
description: Close a completed worktree by landing its branch, archiving the plan, releasing the claim and cleaning up the worktree and branch.
---

# done-worktree — close out a worktree for good

Use when a completed plan should land and its worktree should close. For a pause, leave the
worktree in place and run `node scripts/board.mjs set-state <slug> PAUSED`. Wait if someone is
still working in the worktree or if experiments remain uncommitted. Repos without the spine
follow their own project handbook.

## Before landing

1. Identify the slug and worktree from the request and `git worktree list`. Confirm you are on
   the host with the worktree and its claim exists. Find the plan and its lifecycle folder with
   `node scripts/plan-store-ref.mjs list --repo <checkout>`, which prints no plan text. Read its body,
   Status and completion evidence with `read <id-or-exact-path> --repo <checkout>` via the same tool.
   Use the owning writer commands.
   Keep support docs, specs, the frozen plan index and session history tracked. Never stage
   generated plan or board views or substitute them after an authority fault. Read explicitly
   historical evidence at its specified commit.
2. Finish the plan and meet its acceptance criteria. Ensure the worktree is clean and
   `origin/<branch>` equals HEAD. For plans with `runRecords:`, run
   `node scripts/project/run-records.mjs archive --plan <id>` before the final push.
   After code review, run `node scripts/coord/acceptance-check.mjs <slug>` from any checkout (plans 7531, 8307).
   If it stops because the branch holds no change, it writes no record: commit and run it again, or land
   without a record when the plan changes no file.
   If the plan promised a data write and its save ran but rightly changed nothing, or its own check found
   nothing so the save was rightly not needed, name the report this branch commits in the plan's
   frontmatter before landing, with the result line the project asks for (the project: `seedZeroSaveReport`,
   `ran, 0 changed` or `not needed, 0 changed`, `docs/runbooks/plans-authoring.md`, plans 7915 and 8053). <!-- dangling-ok: the kit does not ship docs/runbooks -->
   Otherwise the close-out records the work as not delivered and parks the plans waiting on it.
   A fact recorded wrongly that way is corrected afterwards only with
   `node scripts/done-worktree.mjs --correct-delivery <id> --report <path> --preview`, then without
   `--preview` (plan 8053, `docs/coord/land-spine.md` § Close-out).
   The land prints the advisory record and proceeds. Fix each unmet line, explain it in the session entry, or [carry it forward](references/carry-forwards.md).
3. Look at what landed beside this branch (plan 8466): `node scripts/coord/landed-beside.mjs <slug>`, after
   a `git fetch origin`. It lists each code file this branch changed that another land also changed since the
   branch was cut. For each one read that plan's change to the file, ask whether the two still agree, run the
   tests that cover the file, and write one line in the session entry (a drain writes it in its run summary).
   Nothing listed means nothing to do. The land prints the same list as information and never stops on it.
   If the look leads to a code change, review that change like any other.
4. Landing rules (the project, `CLAUDE.md` § Plans, specs, landing). Once the acceptance criteria are met and
   review is recorded, run the land yourself without asking. Finish every phase, settle every open
   proving or sanity report item with the operator first (fix or explicit disposition) and never split
   a plan to land. While phases remain, an instruction to "land it" selects the eventual route (local by
   default, cloud only on the operator's request) unless the operator explicitly directs immediate action. <!-- dangling-ok: the kit does not ship CLAUDE.md -->

### 2.5. Pre-merge code review (content-gated)

Record the review for the current reviewable diff. Use `/gpt-review` locally or in full-egress
cloud and `/claude-review` in trusted cloud or on GPT transport failure. Use the runner's
current record when it writes one. Otherwise use `node scripts/record-review.mjs <verdict> --review-method <method>`
and supply `--findings <json>` for NITS or BUGS-FOUND. Use `node scripts/record-review.mjs disposition <key> …`
for every open finding, fixing first where appropriate.

### Wiki decision and live check

- When a wiki decision is due, fold durable learning into the wiki through its writer and run
  `node scripts/record-wiki.mjs WROTE "<pages>"` or `node scripts/record-wiki.mjs SKIP "<why>"`
  for the current diff.
- If `node scripts/feature-recipes.mjs --diff origin/master...HEAD --json` selects recipes
  (`.ids`), record a live-check verdict for the reviewer. Run the live-check skill, or use
  `node scripts/record-live-check.mjs SKIP "<why>" --judge sonnet-subagent --recipes <ids>` <!-- dangling-ok: the project supplies its live-check recorder -->
  after an independent Sonnet subagent confirms the diff changes nothing visible. A box that
  cannot run it records BLOCKED with a reason and the same flags. The live check is advisory.

### 5. Extract carry-forwards to new plans

Resolve carry-forwards before landing. Honor explicit dispositions without asking again.
Follow [Carry-forwards](references/carry-forwards.md) for the recognized headings, dispositions
and questions.

## Land

From MAIN, run the spine once with the target slug.

```bash
node scripts/done-worktree.mjs <slug>
```

The spine merges at the queue head and seals close-out into the merge. A land never rebases
or runs tests. Leave deploys quiet by default and do not ask to deploy. Deploy only on explicit operator instruction
under the project's deployment procedure.

Read `.scratch/done-worktree-<slug>.result.json` for the outcome, including `mergeSha`,
`landId` and `logPath`. The command prints its streaming log path at startup. Report the merge and close-out outcome, including any teardown residue. Repeat the
tool's exact final stdout line, the close-safety banner, as the last line of your message.
A red banner means the named stop still needs resolution. A green banner can include a
teardown warning. Keep the full log and the real process outcome. Do not pipe the land into
`tail` or rely on truncated output.

### The invocation shape is FIXED — never choose a timeout per session

Use the prescribed tool settings. The land arms its own local deadline. Never prefix the
command with `timeout`.

| Where you are           | Invocation                                                                                                                                                                                          |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| LOCAL top-level session | Foreground, bare call.                                                                                                                                                                              |
| LOCAL `--wait`          | Foreground, attended TTY only, for a short queue. The local deadline can end the wait.                                                                                                              |
| CLOUD drain sandbox     | Foreground with a 600000 ms tool timeout. In the project type `node scripts/project/run-land.mjs <slug>`, with ` --wait-chunk` for the wait. <!-- dangling-ok: the kit does not ship scripts/project --> |
| Dispatched subagent     | Foreground with at least 600000 ms tool timeout. Backgrounds nothing.                                                                                                                               |

On the shared local checkout, a top-level branch push runs in the background with an inner `timeout 1800` prefix (CLAUDE.md, Push retry discipline), and a land takes neither.

**A mail-request plan does not archive at land (plan 8131).** A plan with `mailRequests:` frontmatter is re-filed to `ready/` with `phase: mail-closeout` and a `mergeReceipt:`; claim, queue slot and worktree are released as for any land. A re-run finds it there and does nothing more. The project's mail close-out command archives it once every request is verified and answered; `move-plan` refuses that archive without `--mail-closeout-verified`.

## When the normal path stops

`QUEUE_WAIT`, `QUEUE_AT_HEAD` and a lost merge-push race keep the queue slot. All other halts
release it. Leave the queue for any rework while enqueued using
`node scripts/landing-queue.mjs dequeue <slug>`. The spine owns a live LANDING slot.

| State                                        | Where to go                                                                                                                                                                                                                               |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Named `HANDOFF:<CODE>`                       | Read the printed recovery and the [halt-code table](../../../docs/coord/land-spine.md#halt-codes-and-recovery). Use `--resume` only for codes that accept it.                                                                             |
| Queue wait or wait chunk at head             | See the [halt-code table](../../../docs/coord/land-spine.md#halt-codes-and-recovery). Never detach `--wait` or hand-roll model-turn polling. At head run bare.                                                                            |
| Merge-push race exhausted                    | Retry bare at once while retaining the slot.                                                                                                                                                                                              |
| Merge conflict                               | Run `node scripts/cut-worktree.mjs --update --dir <worktree>`. Resolve and commit, rerun the update, push once, and land again at the tail. Re-review only if the reviewable patch changed.                                               |
| Killed land, missing output or exit 255      | Read the result and streaming log first, verify the merge by patch-id when the SHA was re-applied, and follow [Landing recovery under contention](../../../docs/coord/land-spine.md#landing-recovery-under-contention). Never hand-merge. |
| Merge confirmed but close-out interrupted    | Run `node scripts/done-worktree.mjs <slug> --finish-close-out`. Read the tool's result for claim conflicts or teardown residue.                                                                                                           |
| Ambiguous or unowned carry-forward           | Follow [Carry-forwards](references/carry-forwards.md) and the printed decision instructions.                                                                                                                                              |
| Heavy-model orchestrator delegating the call | Follow the [courier recipe](references/courier.md).                                                                                                                                                                                       |
| Vetapp push, queue or host-specific problem  | Use [Push and land triage](../../../docs/runbooks/push-and-land-triage.md#start-here--my-push-or-land-looks-stuck). <!-- dangling-ok: the kit does not ship docs/runbooks -->                                                             |

### Dispatching the spine from a heavy-model orchestrator (the project — courier pattern)

Follow the [courier recipe](references/courier.md).

[History of the old skill](../../../docs/runbooks/history/done-worktree-skill.md). <!-- dangling-ok: the kit does not ship docs/runbooks -->
