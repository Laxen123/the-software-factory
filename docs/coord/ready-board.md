# The ready board

> **This file explains the `/ready-plans` table.** It lives under `docs/` for the same reason as the
> `/orchestrate` and `/local-drain` procedures (see the note at the top of
> [`orchestrator-loop.md`](orchestrator-loop.md)): an unattended session can edit it here. A change to
> the board changes this page in the same commit.

The board answers three questions about the plans in `ready/`: what can be taken now, who builds it,
and why the rest cannot be taken. It only reads. It never stamps, claims, moves or promotes a plan.

## Run it

```bash
node scripts/ready-board.mjs
```

Run it from the repository root. It fetches what it needs itself. Then **paste the whole output into
your reply**, the table and the lines under it. The operator never sees a tool result, only what you
write, so a summary in place of the table means that they saw no table.

After the table, lead with one line: how many plans can be taken now, and why the rest cannot. When
the operator asks about one plan, give its row and explain its line in plain words.

`node scripts/ready-board.mjs --land-only` is another view: the plans whose build is done, or that the
cloud gave back twice, and that wait for a session on the operator's own computer.

## What it prints

```
Ready plans: 4 (sonnet 1 · opus 2 · sol 1), 2 can be taken by a cloud drain now.
┌──────┬───────────────────────────────────┬────────┬──────┬───────────┬───────────┬────────────────┐
│ Plan │               Title               │  Lane  │ Prio │   Epic    │   Cloud   │      Cost      │
├──────┼───────────────────────────────────┼────────┼──────┼───────────┼───────────┼────────────────┤
│ 2383 │ Infra-review-source-page-coverage │ sonnet │      │ sourc · 2 │ ✅ YES    │ $5             │
│ 2486 │ Infra-offline-pytest-gate         │ opus   │  ⚡  │           │ ❌ NO     │ $78 + $0.5 API │
│ 2490 │ Infra-vendor-sign-in              │ opus   │      │           │ ❌ NO CHB │ >$2 ?          │
│ 3341 │ Infra-update-executor-lane-docs   │ sol    │      │           │ ✅ YES    │                │
└──────┴───────────────────────────────────┴────────┴──────┴───────────┴───────────┴────────────────┘
❌ NO · cloud-false (2486) — cloudExec: false — route to a local drain
❌ NO CHB · local-leg (2490) — the cloud part is done, left for the operator's computer: the sign-in at the vendor
? = the cost line of 2490 does not say how much of it is API cost.
```

Above it stand a `source:` line, which names the commit and the plan snapshot the board was read from,
and a warning when that read was incomplete or the local git store needs tidying.

## The columns

| Column | What it means                                                                  |
| ------ | ------------------------------------------------------------------------------ |
| Plan   | The plan's number.                                                             |
| Title  | The plan's name, cut to fit.                                                   |
| Lane   | Who builds the plan: `sonnet`, `opus` or `sol`.                                |
| Prio   | `⚡` high, `↓` low, blank for medium.                                          |
| Epic   | The first 5 characters of the epic's name, and the plan's step in it.          |
| Cloud  | Whether a cloud drain can take the plan now: `✅ YES`, `❌ NO` or `❌ NO CHB`. |
| Cost   | The plan's own cost line.                                                      |

**Lane.** For a plan the cloud builds, it is the queue's own answer
([`cloud-drains.md`](cloud-drains.md)). For a plan the cloud does not build, it is the rule the local
drain dispatches by ([`local-drain-loop.md`](local-drain-loop.md) § Modification 2), and so it is for
every plan in a project that does not tell its cloud drains apart. A `sol` plan is
written by Codex and steered by an Opus helper. `⚡` after the name marks a plan on the fast review
lane. `❓ unknown lane (…)` means that the plan's `execModel:` stamp cannot be read. The name `claude`
means that nobody said who builds the plan.

While the two kinds of cloud drain are not kept apart, `sonnet` on a cloud plan means that the plan is
marked for Sonnet. The line under the table then says that the Opus drains take every cloud plan.

**Cloud.**

- `✅ YES`: a cloud drain can take the plan now, alone or together with its train.
- `❌ NO CHB`: CHB stands for cloud hand-back. The cloud had the plan, gave it back, and it must now be
  finished on the operator's own computer.
- `❌ NO`: it cannot be taken now, for any other reason. A plan that a live session holds is a `NO` too,
  whatever else is true of it.

**Cost.** `$40` is the model use. `$78 + $0.73 API` adds what the plan pays in real money. `>` means "at
least". `$140 ?` means that the plan's cost line gives one figure and does not say how much of it is
API cost. A blank means that the cost line is missing or cannot be read.

**Order.** Plans of an epic come first, A to Z by the epic's full name and then by step, with plans
without a step last. The other plans follow by priority, then lane, then number.

**What is left out.** A delivered plan that only waits for a reply to the person who asked for it (a
mail close-out) is neither shown nor counted, because there is nothing left to build. When nothing else
is in `ready/`, the board says `(no plan to build in ready/.)`.

## The lines under the table, and what to do

Every plan that is not a `YES` is named in one line, with a short code and the reason. Plans with the
same reason share a line.

| Line                                       | What it means                                                     | What to do                                                           |
| ------------------------------------------ | ----------------------------------------------------------------- | -------------------------------------------------------------------- |
| `🚃 via-train`                             | The plans can be taken, but only together as one train            | Nothing. Never claim one of them alone                               |
| `❌ NO · claimed`                          | A live session holds the plan                                     | Nothing. Leave it alone                                              |
| `❌ NO · cloud-false`                      | Stamped for the operator's own computer                           | Run it in a local drain                                              |
| `❌ NO · unstamped`                        | Nobody has decided whether the cloud can run it                   | A spec pass or a board pass stamps it                                |
| `❌ NO · unspecced`                        | It has not been through a spec pass                               | Run the spec pass                                                    |
| `❌ NO · undeclared-provenance`            | Its spec pass did not say who did it                              | Run the spec pass again and stamp who did it                         |
| `❌ NO · blocked-by`                       | It waits for another plan                                         | Wait for that plan to land                                           |
| `❌ NO · blocker_archived_unshipped`       | The plan it waits for was closed without being delivered          | Read that plan's report and give this one a new blocker, or close it |
| `❌ NO · operator-gated`                   | It needs an answer or an act from the operator                    | `/unblock-lane`, or a direct answer                                  |
| `❌ NO · batch`                            | It belongs to a train that cannot be taken now                    | Read the reason. Regroup the train in a board pass if it is stuck    |
| `❌ NO · malformed`, `exec-lane-malformed` | A line or stamp in the plan cannot be read                        | Repair the line the reason names                                     |
| `❌ NO CHB · local-leg`                    | The cloud part is done. The line quotes what is left              | Take it in a session on the operator's own computer                  |
| `❌ NO CHB · cloud-handbacks`              | The cloud gave it back twice with nothing new                     | Claim it locally and find out what stopped the cloud                 |
| `❌ NO CHB · land-local-only`              | It is built, and the cloud will not land it                       | Land it from the operator's own computer                             |
| `⚠ train …`                                | The train needs both kinds of cloud drain                         | Regroup it in a board pass, one builder per train                    |
| `↩ Handed back by a Sonnet drain`          | Opus builds these plans this cycle. Each plan's own note says why | Nothing                                                              |
| `Built already, only the land is left`     | The plans need no build                                           | Nothing. A drain lands them                                          |
| `? = …`                                    | The cost line of these plans is one figure                        | Split the line when the plan is edited next                          |

A code that is not in this table is a new rule of the queue. Its reason stands in the line, and the
code gets a row here.

A line that ends in `-env` (such as `browser-env`) says that the plan needs a cloud machine with more
access than the board looked for. The board already looks for the widest kind, so such a line is a fault
of the board or of its last read.

A wrong-looking Lane or Cloud cell is put right where the stamp is made, in a spec pass or a board pass,
never from here. The reasons behind a local stamp: [`cloud-drains.md`](cloud-drains.md)
§ The cloudExec stamping rubric.

## When it does not print

If the script stops with an error, report the error and do not guess the board. It refuses to print
when the plans or the queue cannot be read, because an empty table would look like "nothing to do".
