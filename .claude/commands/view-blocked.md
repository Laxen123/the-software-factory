---
description: Show every plan in waiting-blocked/ as one ASCII tree of what each one waits on — open plans on top, the plans waiting on them underneath, with a plan that waits on several blockers hung under its deepest one. Read-only, never mutates. Optional argument - a plan id for one branch, or `reasons` to print each plan's stored reason.
---

# /view-blocked

**Current plan reads:** use `node scripts/plan-store-ref.mjs list --repo <checkout>`
(or `read <id-or-exact-path> --repo <checkout>`) and the read-only renderers below.
The returned snapshot owns current lifecycle/body and board state; the familiar
plan folders and board file are rendered views. Never substitute their tracked or
on-disk copies after an authority fault. Explicit historical Git/source evidence
keeps its specified commit. Continue using the existing writer commands for edits.

Render the blocked plans: **which plans are blocked, and on what.** It sits beside `/landing-queue` (what is landing) and `/ready-plans` (what is takeable).

User invocation: `$ARGUMENTS`

## Step 1 — print the tree

Run the read-only renderer from the repo root. A bare number in `$ARGUMENTS` is a plan id (`node scripts/coord/view-blocked.mjs <id>` prints only the branch that holds that plan); the word `reasons` adds `--reasons` (each plan's reason, read from its live Blocked-by line, on a line under it). With no argument, run:

```bash
node scripts/coord/view-blocked.mjs
```

**The renderer's stdout is invisible to the operator: a tool call result is never shown to them, only your own reply text is.** Copy its output **verbatim into your visible reply, inside a code block**: the whole tree, not a paraphrase of counts or a sentence about which plans look stuck. A prose summary in place of the tree is not a valid answer. If your reply text does not contain the actual tree, you have not completed this step.

It prints a shape like this (made-up plans):

```
Blocked: 3 plans behind 1 open plan.

1000 first-example-plan  [in progress]  3 waiting
└─ 1001 second-example-plan
   ├─ 1002 third-example-plan
   └─ 1003 fourth-example-plan  (+ 1004 not delivered)
```

Reading it:

- **Top lines** are open plans other plans wait on, with where they are (`in progress`, `ready, not started`, `merged, work not delivered`, and so on) and how many plans sit under them.
- **A plan hangs under its deepest open blocker.** Its other blockers follow the title as `(+ 1004)`; `not delivered` means the blocker was merged but recorded as not delivering its work, so it still blocks; `not verified` means the land could not confirm delivery, which also still blocks.
- **A folded plan is shown as the plan it was folded into.**
- **Three groups can follow the tree**, each only when it has members: `Nothing left blocking:` (every blocker cleared; the line names the `move-plan` command that re-files it), `Waiting on something that is not a plan:` and `Blocked on each other:`.

## Step 2 — at most three plain bullets

Under the tree, add at most three short bullets, each traceable to the tree you just printed: the biggest top line and how many plans wait on it, anything under `Nothing left blocking`, anything that waits on a `not delivered` plan. Skip a bullet that has nothing to say.

## Rules

- **Read-only.** Never promotes, moves, stamps or claims. A plan under `Nothing left blocking` is re-filed by the existing owners (the land's auto-promoter, or `move-plan`), never from this command.
- **Scope is `waiting-blocked/` only.** The other waiting lanes belong to `/unblock-lane`, `/grill-lane` and the board pass.
- **No fabrication.** Every line traces to renderer output. If the renderer errors (exit 2), report the error rather than guessing a tree.
- **Live snapshot.** The tree shifts as plans land and move; it is true as of the run.
