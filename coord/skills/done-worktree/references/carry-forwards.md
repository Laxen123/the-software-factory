# Carry-forwards

Read this before landing a plan with unfinished items or resolving `CARRYFORWARD_AMBIGUOUS`.

## What the land reads

- In the worktree's latest session entry, the land reads every level-2 section whose heading
  starts with “Carry-forward”, “What's left” or “Remaining”, falling back to the first deeper match.
- Only the first section read can stop the land with a question, for a dash item with no
  disposition. From later sections the land uses the items with a disposition, an exact repeat
  once. Their other items are printed and counted, never asked.
- A line marked `→ open new plan` outside those lists is printed and counted, also in the land
  report, and files nothing. A bold line such as `**Carry-forward**` is not a heading.
- An item with no disposition is not counted when it starts with “none” or “nothing”, or names a
  plan number, a debt ledger or “(filed …)”.
- A resumed close-out reads the same way. It names the follow-ups an earlier close-out already
  filed.
- In the plan body, it reads every matching level-2 section, including “Remaining work” and
  “Carry-forward to parent”. Both sources ignore fenced examples and stop a section at the next
  heading of the same or a higher level. Under subheadings, only items with a disposition count.
- Plan-body bullets need dispositions. Bold dispositions count, such as
  `→ **open new plan**: X`. `→ open new plan (filed)`, `(filed as <id>)` and `(already filed)`
  are records of work already filed and mint nothing.
- Read the land report for follow-ups with no owner, body mint bullets skipped because the session
  entry governs, and plan-body read failures. Bare plan-body bullets are warned about and are
  never minted or gated.
- The land also warns about bullets in other plan-body headings of level 2 or deeper whose title
  contains “carried here” or “open items are carried”, or starts with “carried forward”,
  “carried over” or “still owed”. This also covers level-3+ headings that exactly match
  “Carry-forward”, “What's left” or “Remaining”. These bullets never mint plans or gate the land.
  Give each an owner before landing or move it under a level-2 carry-forward heading with a disposition.

## Decide and record each item

Honor explicit dispositions without asking again. Examples include opening a new plan, declining
the item, recording the shipping SHA or folding it into another plan. Use one disposition per
item. Deferral with a rationale alone leaves the item unresolved.

- **Already done elsewhere.** Strike through the item and record where it landed.
- **Trivially small and clearly scoped.** Do it inline before landing, without asking.
- **Borderline.** Ask in one compact message before landing, with at most two options and 80 words
  per question, without a preamble. Do the accepted work inline and record declined items in the archive.
- **Won't fix.** Requires an explicit operator decline. Record `won't-fix per operator YYYY-MM-DD`.
- **Needs a separate session.** Open a new plan with scope, a trip condition and a back-link to
  its parent. File by readiness. Use `ready/` for ready-to-start, `waiting-date/` for a calendar
  trip, `waiting-trip/` for an external condition and `waiting-blocked/` for an open prerequisite.
  On the current plan board, fresh mints rest in `pending-approval/`; the usual plan workflow
  handles subsequent routing. State the blocker in the body as `Blocked-by-plan: <blocker>.md`. For legacy layouts with no
  lane folders, use the plans root. Use the owning plan tools and the project's current plan index.
- **Operator decision pending.** Resolve it in conversation or open a plan with the choices spelled out.

Every archived carry-forward traces to work shipped here, work assigned to a named new plan,
or an explicit operator decline. Silence is insufficient. If the spine halts on an ambiguous
bullet, ask the operator and use the printed `--resume CARRYFORWARD_AMBIGUOUS --decision …` command.
