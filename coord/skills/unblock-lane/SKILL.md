---
name: unblock-lane
description: 'Use when the operator asks to walk the operator lane, triage waiting-operator, "/unblock-lane", or wants their waiting-operator plans interviewed and cleared instead of spontaneously remembering them. Operator-invoked, heavy-model only (Fable/Opus) — reading plan bodies and judging blocker-type is judgment work, same tier as board-pass. Scope is `waiting-operator/` only (operator 2026-12-07); an argument may narrow it to a plan id or theme in that lane. NEVER touches `waiting-blocked/`, `waiting-trip/`, or `waiting-date/` (board-pass''s objective-promotion lanes).'
---

# /unblock-lane — interactive waiting-operator triage + promote

**Current plan reads:** `node scripts/plan-store-ref.mjs list --repo <checkout>` finds plans.
It prints each plan's key, id, file name, path and lifecycle folder, archived plans included, and no
plan text (`--status <folder>` narrows it).
The reason a plan waits, its body and its `baseSha` come from
`read <id-or-exact-path> --repo <checkout>`, and the read-only renderers below.
The returned snapshot owns current lifecycle/body and board state; the familiar
plan folders and board file are rendered views. Never substitute their tracked or
on-disk copies after an authority fault. Explicit historical Git/source evidence
keeps its specified commit. Continue using the existing writer commands for edits.

Plans land in `waiting-operator/` with an `unblock:` marker and then wait for the operator to
spontaneously remember them (board-pass audit, 2026-07-04: 23 plans, oldest 5 weeks). `board-pass`
Phase 1 already produces a ranked **decision digest** for this lane but does not interview — the
operator still has to read it, decide, and hand-route each one. This skill closes that gap: it walks
`waiting-operator/` plan by plan, asks the operator exactly the question each one needs (and only that
one), folds the answer back into the plan, and promotes what clears.

**Critically, `waiting-operator/` is not one thing.** It hides three different blockers, and only one
of them is actually an interview. Getting this wrong in either direction is the failure mode: nagging
the operator for a decision they can't make (an ACTION-blocked plan needs them to go DO something, not
choose), or auto-promoting a plan that still needs an out-of-band act. **Triage every plan into exactly
one bucket before asking anything.**

## FIRST ACTION — rename this chat to `unblock-lane`, before anything else

Run [the rename step](../rename-session-step.md) before `git fetch`, the lane list or any plan read, so `/state`, the session picker and the CC Watcher widget show the sitting instead of the launch folder. The rename step's page owns the command, the clipboard fallback and when to skip it.

- **The name.** `unblock-lane-<id>` when the sitting was started on one named plan (e.g. `unblock-lane-1356`); `unblock-lane` for the whole lane, a theme or several plans. It stays the same as the walk moves from plan to plan.
- **A walk inside another skill's unfinished work** (an epic sitting, a board pass, a plan this chat has claimed) **keeps that skill's chat name.**

## D0 — Read the lane-door stamp first (plan 6032)

Before triage, read each plan's `## Operator-lane judge` stamp (written by `move-plan` at the park;
`readVerdictStamp` in `scripts/coord/operator-lane-judge.mjs`). A plan whose every question the judge read
as `session` is not an interview: propose sending it back to its working lane with the judge's pick written
under `## Session decisions`, and ask the operator only to confirm the batch of those. An `--operator-park`
override is shown with its reason. A missing or `unjudged` stamp, or one made under other instructions, gets
the usual triage below.

**Then look up what can be looked up, before the batch is confirmed and before any question.** A question
about correcting stored data is checked first against the project's own rule for such corrections and
against the source itself: open the live page now, and read what is stored about it (an earlier ruling,
its reason and its quoted line). When the rule gives the correction to the session and the source plainly
shows the value, write the source line and the decision under `## Session decisions` and take that
question out of the batch. When the source is silent or unclear, or an earlier ruling records why the
source itself is wrong and its line is unchanged, the question stays. Settle only the question the
evidence covers: any other approval in the same plan is still asked. Never write an answer or an approval
card for the operator. In the project the rule is `docs/runbooks/pipeline/stage-6-dossier-and-proof.md` <!-- dangling-ok: the source project's price runbook, not shipped in the kit -->
§ 6.9.4 (what the record's own page plainly prints, plan 8998). Detail:
`docs/coord/plan-lanes.md` § The lane door.

## D1 — Who runs this, and on what model

Operator-invoked (not a periodic sweep board-pass owns automatically — the operator runs this when
they're ready to spend a few minutes clearing the lane). **Heavy-model only (Fable/Opus)**, same tier as
`board-pass` — reading a plan's full body and judging which of the three buckets it falls into, and
drafting the smallest honest option set for a DECISION plan, are both judgment calls a drain/executor
model should not be trusted with.

## D2 — The three-bucket triage (do this for every plan before any question)

| Bucket               | What it means                                                                                                                                                          | What this skill does                                                                                                                                                                                      |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **DECISION-blocked** | The `unblock:` marker names a choice only the operator can make (e.g. "tag vs qualifier axis", "which mitigation: log / surface / accept", "go/no-go on an expansion") | **The only interview bucket** — ask, per D3                                                                                                                                                               |
| **ACTION-blocked**   | The operator must DO an out-of-band thing, not decide one (post a comment, get a sign-off, run a deploy, confirm each outreach recipient)                              | Report it as still-parked with the action named. **Never auto-promote, never interview** — asking "what should we do?" when the answer is already written and just needs doing wastes the operator's turn |
| **SPEC-blocked**     | `stage: stub` waiting on a spec-pass, not on the operator at all                                                                                                       | Hand to `spec-pass` (standalone invocation or flag it for the next `board-pass` spec sweep). **Do not interview the operator** — no answer they give moves a stub forward; it needs the exit-test review  |

**A parked plan whose Blocked-by reads `blocker plan <id> archived without proof of its promised
work`** is an old park: since 2026-12-24 (plan 8627) such a plan stays in `waiting-blocked/`. If the
blocker's work was in fact done, or rightly not needed, do not release the dependent by hand: correct the
blocker with
`node scripts/done-worktree.mjs --correct-delivery <id> --report <path> --preview`, then without
`--preview` (plan 8053). The correction restores and routes every such park it can prove.

Read the plan body far enough to tell which bucket it's actually in — the `unblock:` marker text alone
can look like a question ("which approach?") when the real blocker is that a stub was never spec-passed,
or look actionable when it's really an open fork only the operator can resolve. Whose a question is
follows [the order](../../../docs/coord/plan-lanes.md#grill-at-spec-time). One it gives to the session is
settled under `## Session decisions` during the walk, and you say so.

**A ZEROTH check, before any bucket (plan 4069, operator ruling 2026-09-20): is this row a session
decision, a session-owned close, or a genuine ask?** Sessions decide tech-design/plan-scope forks
themselves now — a `--blocked-by` naming a design/scope call with no `[axis: product|policy|money|
access|data-ruling|hold]` marker, or any question the order gives to the session whatever it is tagged, is
answered on the spot (write the chosen option to `## Session decisions`, `move-plan <id> ready` or the
applicable lane) and never enters the DECISION bucket at all.
Separately, a plan whose premise is refuted, that is superseded, or whose work already shipped elsewhere
is a **session-owned close** — hand-archive it with `move-plan <id> archive`, one outcome switch and a
one-line `--archive-note`: work that another plan took over or shipped is `--folded-into <that plan>`; a
refuted, superseded or dropped plan is `--not-built`; work done with no land is `--delivered`, and the note
says where (§ D4's "Drop it" confirm-round is for an operator CHOOSING to drop something mid-interview;
this is the session recognising the plan is already dead before asking anything) and report it as DONE,
not a proposal awaiting a nod. The same check covers a data correction
that D0's look-up settled: its question is closed, and only what is left of the plan is triaged. Only a row
that survives both checks — a real, axis-tagged, still-alive question — reaches D2's three-bucket triage.

## D3 — Interview protocol (DECISION bucket only)

For an approval gate park (`approvalGates`, plan 5250), first run
`node scripts/approval-gate.mjs status <id>`. Read the proposal and dossier paths from the gate's
handoff. Take the branch name from that gate's `status` output or the `Branch:` line in its
park handoff (the first park has no `adoptBranch` stamp yet). Extract the dossier with
`git show origin/<branch>:<dossier>` into
`.scratch/<id>-<gate>-dossier.html`, then show it to the operator through the render MCP or the
Hobby handbook's local `http.server` fallback. Review the branch blob, not a worktree copy.

**Ask from the live plan, never from a copy.** Right before each question, in the same turn, run
`node scripts/plan-store-ref.mjs read <id>` and build the question from that output. Compare the `baseSha`
it prints with the one from triage: a different value means the plan changed, so sort it into its bucket
again (D2) first. Read the plan once more before you write the answer (D4). If `baseSha` moved while the
operator was answering, tell them what changed, and ask again when the answer no longer fits.

Before an account or a key is asked for, say which others were tried
([the order](../../../docs/coord/plan-lanes.md#grill-at-spec-time)).

One `AskUserQuestion` per plan:

- **Header** = the plan id.
- **Body** = the `unblock:` decision restated in plain language, plus the smallest set of concrete
  options pulled straight from the plan body (the operator can always pick "Other" — never force a
  false choice when the plan itself left it open-ended).
- **Every option ends in a D4 route** (move to `ready/`, wait for X, keep waiting, park long-term,
  drop). Never offer "start the work now in this session": this skill routes plans, it never claims
  or builds one (operator 2026-12-07, confirmed in an /unblock-lane sitting). A plan whose last
  question is the operator's live look at a mockup or a pick goes to `ready/` on a yes; the attended
  session that later picks it up holds that sitting.

**Ranking** — walk the plans in the same order `board-pass` Phase 1's decision digest already uses:
**(age × relevance to currently-active work)**. Don't re-derive a different ordering; if a fresh
`board-pass` digest exists this session, use its ranking directly instead of recomputing it (see D6).

## D4 — On an answer, route it

- **A mail-request close-out park** (`phase: mail-closeout`, `[axis: manual]`, `unblock: manual`; plan 8131) → the answer is a reply send or a waiver. Hand it back to the project's mail close-out command, which records it and archives; never move the plan to `in-progress/` or start a build (the move is refused).
- **A decision on an approval gate park** (`approvalGates`, plan 5250) → run
  `node scripts/approval-gate.mjs record <id> --gate <gate> --approve-recommended`, or
  `node scripts/approval-gate.mjs record <id> --gate <gate> --decisions <file>` for item-specific
  decisions. `record` reads the proposal and dossier blobs, prints the record summary, commits the
  approval record on the adopt branch without a plan worktree, and re-files the plan to `ready/`
  itself. **Do not also run `move-plan` for this gate.** This is a local, attended step; a drain
  never writes or edits an approval record.
- **Another real decision** → fold it into the plan body via `edit-plan.mjs`: add a
  `**Decision (operator YYYY-MM-DD):** …` line, and resolve whatever open fork the body named (don't
  just append the line and leave the ambiguous section untouched — close the loop in the prose too).
  Then `move-plan <id> ready` — **unless** D5 applies (see below).
- **"Wait for X, then do it"** → record the answer as the go and park in `waiting-blocked/`
  naming X by plan id. No second go is needed after X lands (operator 2026-10-05). Only when the
  operator explicitly wants to decide again after X lands, park in `waiting-operator/` with a
  Blocked-by naming X; record that non-default request as a paraphrase and confirm it. D5 still
  applies to a stub.
- **"Not now" / still deciding** → leave it parked in `waiting-operator/`. Optionally refresh the
  `unblock:` marker with the narrowed question, if the conversation sharpened it.
- **"Park it long-term"** → when the answer says this is a deliberate long-term hold rather than a
  near-term decision ("someday", "not this quarter", "stop asking me about this"), `move-plan <id>
parked` (plan 1426) instead of leaving it nagging in `waiting-operator/`. `parked/` is excluded from
  every scan (board-pass, this lane walk, INDEX, drain, claim) and the move is plain and reversible —
  the plan body stays intact and un-parks cleanly via `move-plan <id> <lane>`. This interview is the
  natural producer of `parked/` entries.
- **"Drop it"** → propose a close (`move-plan <id> archive --not-built`, the superseded/wontfix one-liner
  as `--archive-note`) — but closing is itself
  **operator-confirmed, never unilateral**. Draft the one-liner, ask for the nod, then archive. When the
  drop verdict is **beyond-goal** (out of scope, not merely superseded/stale), also append gist + why +
  archive link to `docs/superpowers/plans/FOG.md` § "Out of scope" (plan 1668, via `coord-edit.mjs`) —
  the ledger is what stops the idea being re-proposed by later sweeps.

## D5 — The stub guard: a resolved decision does not skip spec-pass

If a DECISION-bucket plan is _also_ `stage: stub`, resolving the decision does not make it
execution-ready. Record the decision first (per D4), then **hand it to spec-pass** with the decision now
in the body — do not push a stub straight into `ready/` just because the operator answered the open
question. `ready/`'s gate (parseable 💰 banner, specced) still applies to every promotion this skill
makes.

## D6 — Reuse board-pass's classifier and ranking; don't re-roll it

The blocker-classification (which bucket a plan is in) and the digest-ranking (age × relevance) logic
are **shared with `board-pass` Phase 1** — see `coord/skills/board-pass/SKILL.md` § Phase 1 step 4
("Waiting-lane audit — the return path"), specifically its `waiting-operator/` sub-step, which already
builds "the decision digest: one line per plan — name, age, the smallest decision needed, and what
deferring costs. Rank by (age × relevance to currently-active work)." **That is the same digest this
skill interviews from.** If a `board-pass` ran this session, consume its digest directly instead of
re-sweeping the lane yourself. If none ran, apply the same two heuristics described there (age,
relevance-to-active-work) rather than inventing a different ranking or triage split — the plan-1373 D7
drift-prevention goal this skill was asked to honor is exactly "one definition, two callers."

## D7 — Scope

Scope is `waiting-operator/` **only** (operator 2026-12-07, confirmed in an /unblock-lane sitting; it replaces the plan 1668
widening to `loop: hitl` plans in `ready/` and `pending-approval/`). A `loop: hitl` plan in another lane is not
waiting on the operator and is not walked, counted or named here; spec-pass and the executing session own it.
An argument may narrow the walk to a specific plan id
(`/unblock-lane 1356`) or a theme (`/unblock-lane the DK-expansion plans`) — same
targeted-vs-sweep pattern other coord skills use. **Never touch:**

- `waiting-blocked/` — upstream-plan gated, promoted by `board-pass` when the blocker objectively lands.
- `waiting-trip/` — condition-gated, evaluated by `board-pass` against the repo.
- `waiting-date/` — calendar-gated, promoted by `node scripts/coord/date-status.mjs --promote` (plan 6673; the spec sweep and `board-pass` run it) when the date passes.
- `waiting-grill/` — **`/grill-lane` owns it** (plan 2034). Those plans need an hour-long design
  interview producing `## Operator rulings` content; this skill stays 5-minute approval triage and
  must never become a design session. The R1 litmus when a plan could look like either: a go/no-go
  or timing call on an already-specified action is THIS lane; a reply that is _content_ which must
  be written into the body before execution can be specified is the grill lane. If a row genuinely
  belongs there instead, re-route it with `move-plan <id> waiting-grill --blocked-by "<the question in one line>"`, writing the fork into
  `## Grill questions` as a NUMBERED LIST ONLY (plan 4069 session decision S1) — the item opens with
  `N. ` immediately followed by its own `[axis: <tag>]` marker, context indented underneath — never a
  bullet or a bare `--blocked-by` sentence copied over as-is.

The first three are **board-pass's objective-promotion lanes** — nothing in them needs an operator
interview — and the fourth is `/grill-lane`'s, so this skill has no business in any of them even
when invoked broadly.

## When to use / not use

- Use: the operator wants to clear some or all of `waiting-operator/` in one sitting, or asks "what's
  blocked on me right now" and is willing to answer questions about it.
- Do NOT use for a periodic full-board sweep with no interview intent — that's `board-pass` Phase 1
  (produces the digest; this skill is the interactive follow-through on it).
- Do NOT use to promote an ACTION-blocked or SPEC-blocked plan — route those per D2, don't force them
  through the interview path because "the operator is here anyway."

## Common mistakes

| Mistake                                                                | Why it bites                                                                                                                                             |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Asking a question for an ACTION-blocked plan                           | The plan doesn't need a decision, it needs the operator to go do the named thing — a question just adds a turn with no useful answer.                    |
| Interviewing a SPEC-blocked stub                                       | No operator answer turns a stub into a specced plan; that needs the spec-pass exit test.                                                                 |
| Asking from a copy of the plan saved when the walk began               | Another session can rewrite the plan in between, and the operator answers a question that no longer stands (2026-12-07, plan 7302).                      |
| Promoting a resolved-decision stub straight to `ready/`                | Skips the ready-gate (D5) — hand it to spec-pass with the decision recorded first.                                                                       |
| Re-deriving a new triage heuristic or ranking order                    | Duplicates board-pass Phase 1's classifier/digest logic (D6) — the exact drift plan 1373 D7 was meant to close.                                          |
| Offering "build it now" and then claiming the plan                     | The operator expects a yes to mean `ready/`; claiming moves it to `in-progress/` and cuts a worktree nobody asked for (2026-12-07, plans 7577 and 7578). |
| Closing a plan on "drop it" without a confirm round                    | Closing is archival and irreversible-ish; always show the one-liner and get the nod first.                                                               |
| Widening scope into `waiting-blocked/`/`waiting-trip/`/`waiting-date/` | Those lanes are objectively-gated, not operator-interview material — D7 scope is a hard boundary, not a default the operator can loosely wave past.      |
