---
description: Show the plan-504 landing queue as a quick human-readable FIFO table (# / Plan / Lane / Enqueued / Origin, head row marked). Read-only — never mutates the queue. Optional `check` / `live` argument also probes whether the head slot is a live land or a stale head that may be steal-eligible (the plan claims' LANDING state, plan folder, branch-merged, last-commit age).
---

# /landing-queue

**Current plan reads:** use `node scripts/plan-store-ref.mjs list --repo <checkout>`
(or `read <id-or-exact-path> --repo <checkout>`) and the read-only renderers below.
The returned snapshot owns current lifecycle/body and board state; the familiar
plan folders and board file are rendered views. Never substitute their tracked or
on-disk copies after an authority fault. Explicit historical Git/source evidence
keeps its specified commit. Continue using the existing writer commands for edits.


Render the cross-session landing queue (the plan-504 FIFO ordering layer for `done-worktree` lands) as a scannable table, instead of the raw one-line-per-entry `status` output.

User invocation: `$ARGUMENTS`

## Step 1 — print the board

Run the read-only renderer from the repo root:

```bash
node scripts/landing-queue-board.mjs
```

**The renderer's stdout is invisible to the operator — a tool call result is never shown to them, only your own reply text is.** Copy its output **verbatim into your visible reply** (the table itself, not a paraphrase of row counts or the head slug). A prose summary in place of the table is not a valid Step 1 — if your reply text doesn't contain the actual table, you have not completed this step.

It shells the canonical `node scripts/landing-queue.mjs status --json` (which does the authoritative fresh read of the queue ref `refs/heads/coord/landing-queue` — plan 3973; the doc is no longer on master — + landed-orphan prune) and prints:

```
Landing queue: <N> waiting, FIFO order.
┌──────────┬─────────────────────────────┬─────────┬──────────┬──────────┐
│    #     │ Plan                        │ Lane    │ Enqueued │ Origin   │
├──────────┼─────────────────────────────┼─────────┼──────────┼──────────┤
│ 1 (head) │ <slug>                      │ 🟩 free │ HH:MM    │ local    │
│ 2        │ <slug>                      │ 🟥 seed │ HH:MM    │ cloud    │
└──────────┴─────────────────────────────┴─────────┴──────────┴──────────┘
```

Enqueued times are HH:MM UTC (sliced from the stored ISO timestamps). Lane is the plan's seed-write banner: 🟩 free (merges freely) / 🟥 seed (serializes the merge). Origin is derived from the entry's `host` field (already returned by `status --json`, no extra lookup): a host on the canonical local-machine list (`LOCAL_HOST_DENYLIST` in `scripts/cloud-checkout-preflight.mjs`) renders `local`, anything else renders `cloud` (default-deny, same posture as that script). Origin is plain ASCII since plan 2932 — it used to render `🖥 local`, whose U+1F5A5 is counted as two terminal cells but drawn as one, so every local row overflowed the box by a column; all three boards now share the one `local` / `cloud` / `none` vocabulary. It does NOT identify *which* cloud account — the queue has no per-entry account data today. If the queue is empty it prints `Landing queue: empty` — print that and stop.

This step is **read-only**. The renderer only spawns `status --json`; it performs no `coordWrite` and no queue mutation.

## Step 2 — head-liveness probe (ONLY if `$ARGUMENTS` contains `check` or `live`)

If `$ARGUMENTS` is empty, stop after Step 1. Otherwise, the head slot holds the land mutex until it dequeues — a head whose session has died blocks everyone behind it. Probe whether the head (`# 1`) is a **live land** or a **stale head**:

1. **Heartbeat age** — `node scripts/landing-queue.mjs status <head-slug> --json` already showed it's head; the raw `status` line shows its `heartbeat=` ISO. A heartbeat equal to its enqueue time (never bumped) is a soft staleness signal. **Do NOT run `heartbeat` yourself** — that resets the staleness clock and masks a dead head.
2. **Claim state** — since plan 5741 a plan's LANDING / ACTIVE / PAUSED state lives on its claim, not on the board row. Run `node scripts/board.mjs landing-held`: it prints one line per plan whose claim is LANDING, as `<id> LANDING since <iso|unknown> claim=<sha> plan=<slug|-> batch=<slug|->`. Find the head's plan id (or its batch slug). A line for it = actively mid-merge (healthy). No line while at the head of the queue is suspicious (enqueued to land but not landing); `node scripts/claim-plan.mjs status <id>` shows the claim and its state.
3. **Plan folder** — `docs/superpowers/plans/in-progress/<slug>.md` present (not yet landed) vs `archive/<slug>.md` (already landed → orphan queue entry the next queue op self-heals).
4. **Branch merged** — `git merge-base --is-ancestor worktree-<slug> origin/master` (exit 0 = merged).
5. **Commit recency** — `git show -s --format="%cr" worktree-<slug>` (last commit age) and the head of the branch.

Report a one-line verdict: **live land** (its claim is LANDING in `landing-held` and/or recent commits — leave it alone) vs **stale head** (no LANDING claim, no recent commits, heartbeat never bumped — a waiter may `steal` the slot once the holder is confirmed gone, per `landing-queue.mjs steal --confirm-holder-gone`). Do not steal automatically — surface the verdict and let the operator decide.

## Sleeping until your turn (a waiting land session)

This command is the human *viewer*. A **session** waiting for its own land slot (it enqueued, isn't head, and the spine seamed `QUEUE_WAIT`) should not poll in-context — launch `node scripts/landing-queue-watch.mjs <slug>` via Bash `run_in_background: true` and end the turn. The watcher polls `status` in a detached process at zero token cost and exits at head (exit 0; 3 GONE / 4 TIMEOUT), re-invoking the session to re-run `done-worktree <slug>`. Pattern + the `ScheduleWakeup` dead-man fallback: [landing queue procedure](../../docs/coord/landing-queue.md) (plan 968).

**The watcher only waits (plan 5282, 2026-10-26).** A land is a merge that runs no tests, so nothing needs warming: the watcher no longer rebases your branch or re-validates gates during the wait (the keep-hot pass of plans 972 and 2551 is gone). Never put `--pure-poll` in a wait recipe — that opt-out exists for read-only observation of a queue you must not mutate.

## Rules

- **Read-only by default.** Step 1 never mutates. Step 2 only reads (board, plan folder, git) — never `heartbeat`, `dequeue`, or `steal` the queue without an explicit operator go-ahead.
- **No fabrication.** Every line traces to the renderer output or a real probe; if `landing-queue-board.mjs` errors, report the error rather than guessing the queue.
- **Verbatim means verbatim.** A real incident (2026-07-26): three consecutive invocations ran the renderer correctly but replied with only a prose summary ("N waiting, head is X") — the operator never actually saw a table because tool output isn't visible to them. Reproducing the table in your own reply text is the deliverable of Step 1, not an optional nicety.
