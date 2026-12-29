---
name: board-pass
description: 'Use for /board-pass or a review of open plans. Use Fable or Opus on Claude and the host runtime elsewhere. Codex spec passes use Astra by default. Phase 1 runs spec-pass and ranks batch, fold and waiting-lane findings. It applies pre-authorized stamps, promotions with proven conditions, fog graduations and batch changes. Phase 2 acts on remaining proposals after item-by-item operator approval. Board curation only.'
---

# board-pass — the periodic heavy-model pass over the whole plan board

**Current plan reads:** `node scripts/plan-store-ref.mjs list --repo <checkout>` finds plans.
It prints each plan's key, id, file name, path and lifecycle folder, archived plans included, and no
plan text (`--status <folder>` narrows it).
A plan's frontmatter, blocker line and evidence come from `read <id-or-exact-path> --repo <checkout>`,
from `list --status <folder> --full` when a whole folder is judged, or from the read-only renderers below.
The returned snapshot owns current lifecycle/body and board state; the familiar
plan folders and board file are rendered views. Never substitute their tracked or
on-disk copies after an authority fault. Explicit historical Git/source evidence
keeps its specified commit. Continue using the existing writer commands for edits.

For native Codex, follow the [Codex runtime](../codex-runtime.md#spec-pass-helpers).

One command, two phases, one report, one execute pass. Phase 1 is the unchanged sweep-and-propose
product; Phase 2 is new (plan 1373 D1) — it collapses the old "board-pass proposes, then a SEPARATE
`consolidate`/`spec-pass` invocation re-derives the same analysis to actually do it" friction into one
skill, gated by the same operator turn that already existed between them. **REQUIRED SUB-SKILLS:**
spec-pass, consolidate (via `consolidate/references/fold-procedure.md`), batch-train's
`references/share-a-land.md`.

Why the waiting-lane sweep exists: the waiting lanes have no return path — plans enter
`waiting-operator`/`waiting-trip` with a marker and then wait for someone to spontaneously remember them
(2026-07-04 audit: 22 in waiting-operator, oldest 5 weeks; 19 waiting-trip conditions nobody evaluates).
This pass IS the return path. Why the `pending-approval/` sweep exists: since plan 1371, every fresh
mint rests there un-routed by design — board-pass is its ONLY normal exit (see Phase 1 step 2).

---

Never add, stamp or propose a push-, land- or deploy-time step that can stop on a test result or a wall clock on this pass's own judgment: that needs the operator's yes for that step, by plan (the project `CLAUDE.md`, operator ruling 2026-10-26, plan 5282). An old plan may still carry the retired land-gate stamp; readers ignore it.

## FIRST ACTION — rename this chat to `boardpass`, before anything else

The moment this skill fires, before `git fetch`, the spec-sweep lock probe (the spec locks of § 2) or any inventory, so `/state`, the session picker and the CC Watcher widget show `boardpass` instead of the launch folder. Run the rename step on `coord/skills/rename-session-step.md` with the name `boardpass`: it renames the chat itself through the `rename-session` skill, and copies `/rename boardpass` to the clipboard only when that fails. The page also says when to skip it (a dispatched subagent, a cloud or headless run, a chat the operator already named).

---

## Phase 1 — Sweep + Propose

Run `node scripts/coord/drafts-status.mjs` and include the drafts, ages and open choices in the report. Leave `drafts/` alone throughout both phases. Never review, fold or route a draft.

The product is unchanged from the single-phase skill: a ranked decision report. Pre-authorized stamps
and objectively-met promotions execute inline during the sweep (no gate needed — they're facts, not
judgment calls); everything else is a **proposal** that Phase 2 will not touch until the operator says go.

### 1. Inventory

There is no drain-marker reconcile step any more (the plan-3659 tool was deleted): a drain that
picks a ready plan with a leftover `claude/drain-<slug>` branch on origin adopts that branch itself
(plan 5741 S26), so nothing needs projecting before inventory reads `ready/`.

Start with `git fetch origin` (judge against `origin/master`, never a drifting local ref). List every active
folder — `pending-approval/`, `ready/`, `in-progress/`, all `waiting-*/` — with counts. Note
`in-progress/` staleness (a >6h-quiet claim is a liveness question, not yours to break — surface it).

### 2. Spec sweep

**Spec locks (plans 2144, 7009) — before touching `pending-approval/`.** The scheduled cloud
spec-sweep routine sweeps the same folder on its own cycle; take the plans' own locks before starting
so two passes never double-work the same stub (the 2026-07-20 collision: a 5-verifier ~370k-token
fan-out that ended up pure confirmation of what the routine had already stamped minutes earlier).
The lock sits on each plan, so nothing board-wide is held and this pass never waits. For the
`pending-approval/` phase run `node scripts/spec-sweep-lock.mjs acquire --pending` from the the project
checkout and keep the printed `run`:

- Exit 0 — the answer's `taken` and `reacquired` lists are this phase's work; sweep those stubs only. A stub in
  `heldByOthers` is left to the run that holds it and named in the report. Report the count of
  `deferred` plans left for the next pass. Release each plan after
  its last write (`node scripts/spec-sweep-lock.mjs release --run <run> --plans <ids>`), and release
  any plan you took but will not check right after the re-check (see [spec-pass lock results](../spec-pass/references/locks.md)).
- Exit 3 — every pending stub is held by another pass: there is nothing to check in this phase.
  Name the holders in the report and go on to the rest of the board.
- Exit 4 — locking unavailable (coord-ref push denied). Fall back to a commit-signature scan:
  `git fetch origin`, then scan the last ~30 min of `origin/master` commit subjects for
  `spec-sweep —` / `board-pass reconcile —`; a hit means re-list and sweep only what is still
  unstamped (the guard still refuses helpers for a plan another run holds). No hit → proceed unlocked as usual.
  In either case, use [the exit-4 lock results](../spec-pass/references/locks.md#read-acquire-results) to label locks still held and leave lost plans to their holders.

**Sweep `pending-approval/` first after both acquires.** It is the default fresh-mint holding folder (plan 1371) — every
`stage: stub` plan there is un-routed until this pass stamps it `specced` and routes it
(`move-plan <id> ready` or the matching `waiting-*`). This is `pending-approval/`'s ONLY normal exit;
treat clearing it as this step's first action, ahead of any other stub sitting in `ready/`/`waiting-*/`.
Route a stub that names an epic like any other stub, under `coord/skills/spec-pass/SKILL.md` § Tasks of an epic.

Right after the `pending-approval/` acquire, and before any helper starts or any plan lock is
released, list the remaining `stage: stub` plans in claimable folders and the stale `specced`
plans. Take their locks with
`node scripts/spec-sweep-lock.mjs acquire --plans <the stubs and stale specced plans it re-checks> --run <run>`
(plan 7009, S12), if the list has any IDs. This acquire counts the run's live locks toward the cap
in [spec-pass step 5](../spec-pass/SKILL.md#procedure-per-plan), so both sets share one pass. Use the
[shared acquire results](../spec-pass/references/locks.md#read-acquire-results) for this set and check
it in batch mode after the pending stubs. Stale means
**date-based** (>14 days since the `specReview` sha's commit date). Raw commit-distance to
`origin/master` is dead-on-arrival under coord-commit churn (~2,000 commits/2 days observed would flag a
same-afternoon spec sha as 300+ behind, re-speccing the whole board every pass) — if a commit-distance
signal is still wanted alongside the date window, count ONLY commits touching that plan's own
file-surface (`git rev-list --count <specReview-sha>..origin/master -- <surface>`), never raw master
distance. Apply the exit test (could Sonnet execute this
without a judgment call on a correctness-critical surface?): write `## Execution notes for the drain`
(that earns the `whole-plan-worker` verdict); a plan whose calls cannot be front-loaded follows the
[spec-pass litmus](../spec-pass/SKILL.md#the-execmodel-litmus-test) and runs orchestrator-held. Stamps are the spec-pass product — pre-authorized, no per-plan ask, and they
execute immediately in Phase 1 (a stamp is a verdict, not a mutation the operator needs to bless).

**Sweep mechanics — one helper per plan (plan 6486).** The stubs of a board pass go through the
spec-pass skill's own rule: `coord/skills/spec-pass/SKILL.md` § Before step 1. On Claude, with two or more
stubs the main session relates them first, gives every plan its own helper (Opus, xhigh effort,
both pinned on the dispatch; operator ruling 2026-11-21; or an Astra reviewer when the skill's
switch or the request says so, plan 8815), and reconciles the returns before it
stamps and routes. The helper judges each plan and the main session reconciles them, so the older
rule here (one read-only Sonnet verifier per stub at four or more, with the heavy model making
every verdict itself) is retired; there is one fan-out rule and it lives in the spec-pass skill.
A spec pass in either phase of a native Codex board pass follows the
[Codex spec-pass procedure](../codex-runtime.md#spec-pass-helpers).
By default an Astra orchestrator starts one fresh `gpt-6.3-astra` xhigh helper
per plan, including a one-stub pass. Each Astra helper may delegate read-only research to
eligible non-Astra subagents. The orchestrator owns the locks, reconciliation and writes (plan 7939).

**Operator in-session → ask mid-sweep, never defer the question.** Sweep momentum is not a reason to
skip spec-pass step 3b: when a plan's front-loadable call needs OPERATOR judgment
([the order](../../../docs/coord/plan-lanes.md#grill-at-spec-time) says which calls do) and the operator is
present, pause the sweep and ask (one grouped question set per plan, recommended answers attached)
before stamping or routing — do not silently park it to `waiting-operator/` and do not fold the question
into the end report. The report's decision digest covers the operator-ABSENT case; it is not a
substitute for asking someone who is sitting right there. When a stub trips spec-pass's
**grill-escalation triggers** (step 3b: a refuted operator-observation premise, user-facing claim
semantics with an unverifiable default, or an explicit "grill me", each as that step bounds it) run the full /grilling interview
mid-pass — one question at a time, answers folded into the plan body — instead of the one-shot
grouped set (added 2026-07-16, seventeenth pass: plan 1905's frame reversed at question 3).

### 2b. Fog sweep (plan 1668)

Open `docs/superpowers/plans/FOG.md`. For each patch under `## Not yet specified`, apply the wayfinder
discriminator: **stub when the question can be stated precisely now (even if blocked); fog when it
can't.** A graduated patch → mint the stub(s) it implies (`next-plan-id.mjs claim`, normal mint-time
authorship duty; each mint carries an `epic:` key chosen as `coord/skills/author-plan/SKILL.md` says) and delete the patch from the section in the same pass — one patch may yield several <!-- dangling-ok: the sibling skill is not in the kit manifest -->
plans or none; **never pre-slice fog into stub-sized pieces to force a graduation.** Still-fog → leave
it (sharpen the wording if the sweep learned something). Minting from graduated fog is pre-authorized
like stamps (plan authoring is never gated); the fresh stubs then ride this same pass's spec sweep.
The reverse edge exists too: spec-pass may DEMOTE a stub to fog ([Escalation](../spec-pass/references/helper.md#escalation)) — this sweep is
where those patches get re-tested. FOG.md edits go through `coord-edit.mjs`, master-side.
**Naming (plan 2329):** `--category` must come from the allowlist and any country-scoped plan carries its
country token (`se`/`no`/`dk`/`uk` — prose says `uk`, never `gb`); the mint gate hard-fails an unknown
category. Table + rules: `docs/coord/plan-lanes.md` § Plan naming.

### 3. Batch sweep

**FIRST ACTION of this step: Read `batch-train/references/share-a-land.md` IN FULL — with the Read
tool, this pass, not from memory of a prior pass or the one-line summaries other docs carry.** The
§ "small-🟩 execution-notes class" section is the part passes skip, and skipping it inverts the default the
wrong way (the 43rd pass, 2026-07-27, proposed 2 batches from a secondhand reading; the corrected
re-sweep against the actual file produced 4 covering 14 of 17 ready plans).

**The sweep input is the ENTIRE post-spec `ready/` pool — pre-existing singles included, never just
the stubs this pass routed.** Invoke **consolidate** in sweep mode over that pool. For each candidate
cluster, apply **the share-a-land criterion** from the file just read; don't restate it here. Three
outcomes: leave separate (default OUTSIDE the small-🟩 execution-notes class; INSIDE it the default inverts —
batch, and solo needs a written reason), propose an
**execution batch** (plan files stay separate; only the worktree/review/land are shared — plan 1364),
or propose a **fold** (true duplicates / a work unit that shouldn't be split). Reserve folds for the
cases the coherence test actually calls for. Coord-machinery plans should essentially always ride one
batch. Proposing nothing is a valid result only outside the small-🟩 execution-notes class.

**Exit condition (checkable, and the report must state the count):** the sweep is not done until
every 🟩 non-hitl plan of either batchable lane with execution notes in `ready/` is either (a) a member of a
`proposed`/`claimed` batch folder, or (b) listed with a written reason in the batches README
§ "Not batched (ready/ singles), with reasons" — from THIS pass or still-accurate from a prior one.
Count the leftovers before writing the report; a nonzero uncovered count in the report is a sweep
bug, not a style choice.

**Persist the rosters — they are NOT report-only.** Follow `batch-train/references/persist-batches.md`
(folder shape, reconcile rules, `gate` discipline, the README "Not batched" section, the 2026-07-14
auto-approval and the report/veto format); don't restate it here. board-pass still never runs the
train (a batch executes via a separate `batch-train` invocation or the drain); maintaining the batch
folders is part of the sweep, pre-authorized like stamps.
Criterion for a batch OUTSIDE the small-🟩 execution-notes class (operator 2026-07-04): plans that FIT
TOGETHER (same subsystem, a reviewer's one pass), never "shares a queue slot". For the
small-🟩 execution-notes class that precedent is OVERTURNED and the default inverts — see
`batch-train/references/share-a-land.md` § The small-🟩 execution-notes class (plan 2459 ruling, landed via
plan 2516); don't restate the class rule here.

**Epics (plan 6860, replacing the `program` grouping of plan 1840).** Independent of batch/fold eligibility, the report groups plans by the epic they name: one section per open epic, from `node scripts/epics-view.mjs` (tasks by state, the step the work is at, whether an orchestrator holds it), with the warnings the view prints under it, in place of the old thread of plans sharing one tag. The report also names, each on its own line: <!-- dangling-ok: the epic view is a project script, not shipped in the kit yet -->

- every epic whose steps have all landed except the proof step, so the orchestrator can mint the proof plan;
- every plan outside `archive/` with no `epic:` key, each with a proposed key (`epic: <slug>` and `epicStep: <n>`, or `epic: none`) chosen as `coord/skills/spec-pass/SKILL.md` § Tasks of an epic says. When placement is unclear, propose the nearest existing step when the epic fits and name the uncertainty in the report. Phase 2 applies the keys the operator approves, in one call: `node scripts/edit-plan.mjs <id> --set epic=<slug> --set epicStep=<n> --also <id…>` (a plan another session has claimed needs `--claimed-override "<reason>"`; `--set epic=none` drops the step, so build the call from the current board, never a stale table).

A board pass routes an epic’s tasks under `coord/skills/spec-pass/SKILL.md` § Tasks of an epic whoever holds the claim. The board pass never writes an epic file.

**Emit the `## Dependencies` block (plan 1373 D4).** Reconcile this block into the ONE global
`docs/superpowers/batches/dependencies.md` every pass (moved out of `proposed.md` by plan 1467) — it is
what `scripts/batches-view.mjs` (the `/batches` view skill's render helper) parses, so its shape is a
contract, not a suggestion:

````
## Dependencies

```dependencies
<left> <relation> <right> [: <free-text reason>]
```
````

- One edge per line, inside a **single** fenced block whose info-string is exactly `dependencies`,
  directly under a `## Dependencies` heading (matched loosely — trailing prose on the heading line is
  fine).
- `<left>` / `<right>` are each either a batch slug (`batch-2026-07-05-seed-heavy`) or a bare plan id
  (`1371`) — whichever the edge concerns. Batch-vs-batch, batch-vs-non-batched-plan, and plan-vs-plan
  edges are all the same shape.
- `<relation>` is one of `blocked-by` | `overlaps` | `order-after`. These are recorded exactly as
  computed — directional relations (`blocked-by`, `order-after`) are NOT auto-reversed by the parser;
  write both directions explicitly if both are meaningful.
- An optional ` : <reason>` suffix is free text, rendered verbatim (e.g. the specific shard/file that
  collided).
- Blank lines and `#`-prefixed comment lines inside the fence are ignored. A line that doesn't match the
  2-or-3-part shape is SKIPPED, never fatal.

Emit the edges you already compute during this sweep: explicit `Blocked-by` relations, 🟥 record-shard
collisions (e.g. two batches both touching record-034), file-surface overlaps (including a batch
overlapping a NON-batched single plan — e.g. `1371 overlaps 1362`), and land-ordering constraints within
or across batches. Reconcile the whole block every pass — add, re-shuffle, or drop edges as the board
changes; don't just append.

**Annotate per-member execModel in the report** (🟣 claude next to each id; 🟢 where the member has execution notes) in the same style
`/batches` renders it live from frontmatter — this keeps your own report and the durable view consistent
even though `/batches` recomputes it independently from each plan's current frontmatter (never from a
value cached in the roster doc, which would drift). Sol members carry 🔶 and can share all-Sol or mixed trains under the same composition test. Resolve the member lane first: Sol rides a fresh pinned Opus car using `pickup-plan` § 8.7, Claude follows its dispatch verdict.

### 4. Waiting-lane audit — the return path

- `waiting-blocked/`: for each `Blocked-by`, check whether the blocker has archived and shipped on `origin/master`, or carries a valid heartbeat whose latest landed tick is strictly after the waiter’s valid `blockedSince` date (missing dates stay blocked; use `lint-stale-blocked.mjs`).
  A `waiting-blocked/` park must name its blocking PLAN by number (plan 4357; `move-plan` refuses a
  condition-only line) — if only a condition exists, mint the plan for it first and name its number.
  Landed → **promote** (`move-plan <id> ready`, objectively met = pre-authorized) and report it.
  A `stage: stub` plan cannot enter `ready/`: when its every blocker has landed, move it to
  `pending-approval/` instead (`move-plan <id> pending-approval`, the same exit the land-time mover
  uses; objectively met = pre-authorized), where it waits for a spec pass. A blocker folded into
  another plan (`foldedInto`) has landed when that plan has; a blocker whose Status line says it was
  folded but carries no `foldedInto` key is named by `lint-stale-blocked.mjs`; record the key
  rather than reading the prose.
  The mover refuses a cloud plan over the configured spend ceiling on either forecast axis;
  route that one to `waiting-operator/` with its printed `[axis: money]` command. Spent separate-go
  prose does not require a second go after the prerequisite lands (operator 2026-10-05).
- **`ready/` Blocked-by staleness (same rule, different folder) — BODY HYGIENE, not a stopgap:** a
  `ready/` plan can carry a `Blocked-by` line in its BODY; check each against the archive and, where
  the blocker landed, erase the stale line (objectively met, pre-authorized). Since plan 1819 landed
  (2026-07-14) the oracle resolves each named id against `archive/` itself, so a satisfied blocker no
  longer hides the plan from the drain — it is included with a `staleBlockedBy` warning in the oracle
  JSON. What the oracle does NOT do is edit the body, so the stale line survives every run until this
  sweep removes it; a shipped-vs-merely-archived blocker is a further distinction the oracle draws
  (plan 2496) and a `blocked-archived-not-shipped` reason still excludes. The original incident —
  plans 1790/1794/1787/1815 sitting drain-invisible on satisfied blockers until the operator asked —
  is the class 1819 closed, and the reason this line is worth keeping honest.
- `waiting-date/`: run `node scripts/coord/date-status.mjs --promote` (plan 6673) rather than reading dates by eye. It is model-free and routes each due plan like a landed blocker (`ready/`, `pending-approval/` or `waiting-operator/`); the spec sweep runs it too, and this is the second path for cycles when no sweep trigger is on. Plans it lists as UNREADABLE have no date line: give each a line-start `**Trip-date:** YYYY-MM-DD` line naming a real day (correcting an impossible date already there) through `node scripts/edit-plan.mjs <id> --find … --replace …` (never a raw edit of the plan file).
- `waiting-trip/`: run `node scripts/trip-status.mjs` (plan 2679) — read-only, no network, no
  mutations. Every 🔔 TRIPPED row is a promotion candidate (**promote**, same as a landed
  `waiting-blocked` blocker). A `manual` row stays parked (its trip is human-observed, not
  machine-checkable) and a `⚠ probe-error` row is reported, not promoted. A `∅ no-marker` row is
  missing its `tripCheck:` stamp (`docs/coord/plan-lanes.md` § waiting-trip) — add one in the
  same pass rather than leaving it un-evaluated. A `↷ moved (re-read)` row is NOT a finding at all: a
  parallel session re-filed that plan out of the lane mid-run — do NOT stamp it and do NOT chase it
  to its new folder; re-run the script if you need a settled table.
- **cloudExec backstop on every promotion to `ready/`** (plan 1796): if the promoted plan carries no
  `cloudExec` stamp (a pre-1796 spec — spec-pass now stamps it at verdict time), stamp it as part of
  the promotion via spec-pass step 4's rubric (`node scripts/stamp-cloud-exec.mjs <id> true|false
--reason "…"`), reading enough of the plan to judge cloud-safety. Pre-authorized like every stamp.
  Unstamped-on-`ready/` is safe (never cloud-picked) but wastes the cloud lane.
  **Adjudicate using the [spec-pass cloud rubric](../spec-pass/references/cloud.md)** — concrete false-list only; judgment-work / seed writes / plain HTTP
  fetches are NEVER false reasons; a mostly-headless plan with a local tail gets the tail carved out
  as a close-out follow-up and stamped true (split-don't-sink); re-adjudicate existing `false`
  stamps whose banner reason the rubric no longer supports.
- **Session-owned closes (plan 4069, operator ruling 2026-09-20) apply across every lane a plan
  might rest in, not just `waiting-operator/`.** A plan whose premise is refuted, that is superseded,
  or whose work already shipped elsewhere is hand-archived by THIS pass, in Phase 1, with
  `move-plan <id> archive`, one outcome switch and a one-line `--archive-note`: work that another plan took
  over or shipped is `--folded-into <that plan>`; a refuted, superseded or dropped plan is `--not-built`;
  work done with no land is `--delivered`, and the note says where. Never proposed and never parked to ask ("close this superseded plan?" was itself 11% of the
  audited `waiting-operator/` corpus and is exactly the shape this closes). Archive is reversible, which
  is why it does not need the operator's turn first. § 5's report lists these as DONE closes, alongside
  the digest, never as an open proposal.
- `waiting-operator/`: **NO moves, ever, in Phase 1** — this lane is the operator's. Build the
  **decision digest** instead: one line per plan — name, age, the smallest decision needed, and what
  deferring costs. Rank by (age × relevance to currently-active work). **First re-triage every row
  against the axis list (plan 4069, operator ruling 2026-09-20):** a row whose `--blocked-by` is a
  technical-design or plan-scope call with no `[axis: product|policy|money|access|data-ruling|hold]`
  marker is a session decision, not a digest line. So is any question
  [the order](../../../docs/coord/plan-lanes.md#grill-at-spec-time) gives to the session, whatever it is
  tagged. A Phase-2 item drafts the `## Session decisions` entry and routes the plan itself (§ 5), and it is
  never presented to the operator. Only rows the order asks make the digest. Plans that look superseded or stale get flagged as **close candidates** with a
  one-line "not doing this because…" draft — propose, never close unilaterally, UNLESS the premise is
  refuted or the work already shipped elsewhere, in which case the session-owned close above applies and
  the row is reported as a DONE close, not a proposal. (Phase 2 CAN execute an approved `waiting-operator`
  route or close, once the operator has picked one from this digest — see Phase 2.)
- **Lane-door stamps (plan 6032), both operator lanes.** Read each resident's `## Operator-lane judge` stamp
  (`readVerdictStamp`, `scripts/coord/operator-lane-judge.mjs`) in the waiting-lane audit: a plan whose every
  question was judged `session` is listed as a route-out proposal with the judge's pick; an `--operator-park`
  override is listed with its reason; a missing or `unjudged` stamp, or one made under other instructions,
  means no independent reader has judged the question as things stand (the spec-sweep backstop judges those). See `docs/coord/plan-lanes.md` § The lane door.
- `waiting-grill/` (plan 2034): **NO moves and NO interview in Phase 1** — the lane belongs to
  `/grill-lane`, and asking a grill question here is exactly the inline-blocking this whole taxonomy
  exists to prevent. Same re-triage as `waiting-operator/` above: a plan whose `## Grill questions`
  entries are all the session's under the same order is a session-decidable plan, not
  a grill-lane wait — resolve it into `## Session decisions` and route out in Phase 2 rather than
  leaving it for a sitting that has nothing real to ask. Since plan 4069 session decision S1, `##
Grill questions` is a NUMBERED LIST ONLY — an item that survives re-triage still needs its own `N. `
  opener carrying an `[axis: <tag>]` marker, with any context indented underneath it, never rewritten as
  loose prose while re-triaging. Always report **lane size + oldest-plan age** alongside the other
  lanes. At **≥3 plans or oldest ≥7 days**, add one line to the report proposing a sitting: "grill lane
  at N plans / oldest X days — worth a /grill-lane session?" A nudge in a report the operator already
  reads; never a gate, never a hook. A plan whose questions have obviously dissolved (superseded,
  answered elsewhere) is a normal Phase-2 route-out proposal — mark the item itself with the literal
  `[RESOLVED]`/`[RULED]`/`[ANSWERED]` token immediately after its axis tag (the move-plan.mjs entry
  guard reads only that literal position, never prose) or move it to `## Operator rulings` / `##
Session decisions`, satisfying the exit guard without any grilling session.
- `parked/`: **SKIP entirely — not swept, not audited, not digested** (plan 1426). It is the operator's
  long-term freezer: a parked plan is alive and resurrectable but deliberately invisible to every scan
  (INDEX, drain, claim, this sweep) until the operator un-parks it (`move-plan <id> <lane>`). It is
  neither an active lane nor a waiting lane — no return-path check applies. When a Phase-2 route or an
  operator answer amounts to "long-term hold, stop surfacing this", `move-plan <id> parked` is the
  destination (contrast `waiting-operator/`, the short-term actively-surfaced lane).

### 4b. Debt-ledger report (plan 4199)

After `git fetch origin`, run `node scripts/coord/infra-debt-report.mjs --check --ref origin/master`
and the same command with `--ledger <path> --no-sweep-date-ok` for any other debt ledger the project keeps beside it
— for the Stage 6 pipeline ledger that is
`node scripts/coord/infra-debt-report.mjs --check --ref origin/master --ledger docs/handoff/pipeline-debt.md --no-sweep-date-ok`<!-- dangling-ok: the optional project domain ledger; an adopter without one skips this command -->
— read-only, always exit 0, and `--ref` reads the committed ledger rather than whatever copy this
checkout holds. Each prints one `INFRA-DEBT: OK|SWEEP DUE (…)` line (entry count, size, oldest entry
and its age, last-sweep date) and, when a sweep is due, the reasons: last sweep older than 21 days,
off-contract or missing tags, newest-first inversions, undated lines, duplicate-slug clusters,
terminal-marker lines still standing, faults in the cause list. A ledger with a `## Causes` section
also prints a `cause list:` line under its headline (causes, free to rank, seen again, new and older
unread lines). Copy both headlines into § 5's report, and the `cause list:` line when there is one.
When that line counts a cause as seen again, run the report without `--check` to get its name: each
cause under `seen again` is a decision for the operator. On `SWEEP DUE`, PROPOSE a
sweep (a Phase-2 item, never executed in Phase 1): the full report (drop `--check`) names the lines,
and the sweep procedure — report-only verifiers, verify-then-delete on an affirmative shipped verdict
only, slugs an open plan owns left alone, small master-only commits — is the one plan 4199 ran (its
plan body records the checklist). Never edit either ledger from this pass: they are hand-edited on
MASTER only, and a delete needs per-line evidence this report does not carry.

### 5. The report (operator-comms style — plain-English status first, decisions before recaps)

- Lead: folder counts (now including `pending-approval/`), board-size trend vs the last pass if known,
  and the **top 3 decisions** worth the operator's next five minutes.
- Sections: newly specced (with execModel split) · fog sweep (patches graduated → minted stub ids,
  patches left in fog) · proposed batches (members + per-member execModel +
  saved land cycles) · proposed folds (members + reconciled banners, drafted per
  `consolidate/references/fold-procedure.md` step 2 so Phase 2 can mint directly) · orchestrator-held residue
  · promotions made (blocker-landed / date / trip / pending-approval routes) · decision digest
  (`waiting-operator`, ranked) · grill-lane size + oldest age (with the ≥3-or-≥7-days nudge when it
  trips) · the two debt-ledger lines from § 4b, with each `cause list:` line and, as a decision for
  the operator, each cause named under `seen again` (plus the sweep proposal when either says
  `SWEEP DUE`) · session decisions recorded this pass (plan/id + the fork resolved — DONE, not a proposal) ·
  session-owned closes (plan 4069, § 4 Waiting-lane audit above — refuted-premise/superseded/
  already-shipped archives, also listed as DONE, never as a proposal awaiting a go) · close candidates
  (the remaining, genuinely ambiguous ones, which still need the operator's nod).
- One health number: the **meta-plan share** of the active board (coordination-machinery plans ÷ total).
  Rising or stuck above ~20% → say so and recommend the next coord plan REMOVE machinery rather than add
  it (operator doctrine 2026-07-04).
- A second health number (plan 2943, the evidence-floor standing loop metric — `docs/coord/plan-lanes.md`
  § The evidence floor): the **sitting's evidence mix** — of the stubs this pass stamped `specced`, how many
  carry `evidence: latent` vs `observed-*`/`operator`. Report the latent count and the observed:latent
  ratio; a rising latent share is the review-machine-as-plan-factory pattern the floor exists to catch,
  and a `latent` product-family (`Pipe`/`DQ`/`App`/`UI`) stub this pass routes to `ready/` is refused
  there (`move-plan`'s evidence-floor gate) — fold it to a line or upgrade the class instead.
- Every proposal (fold / close / `waiting-operator` route) is written with enough detail that Phase 2 can
  execute it directly off this report — an approved fold's draft body, an approved close's one-liner, an
  approved route's target folder — without re-deriving anything.

---

## Phase 2 — Execute (fires on the operator's per-item "go")

**The operator's turn between the phases IS the gate** — the same gate that used to sit between
board-pass and a manually-invoked `consolidate`/`spec-pass`, now inside one skill. The operator responds
to the Phase 1 report per item ("fold the seed-dental pair", "promote 1319", "close 1245", "route 1356
to waiting-trip") — Phase 2 carries out exactly those approved items, reusing the Phase-1 analysis:

- **Approved folds** — only once this pass holds the spec lock of every member (`acquire --plans <the members> --fold`; a member another run holds waits for the next pass). Execute via the shared procedure at
  `consolidate/references/fold-procedure.md`, starting from its Step 3 (Mint), using the body Phase 1
  already drafted while proposing it. **No separate `consolidate` invocation needed** for a fold
  proposed in this same board-pass.
- **Approved promotions** — `move-plan <id> <target>` (already-identified target from Phase 1's
  waiting-lane audit or a `pending-approval/` route), or — since plan 3973 (T2) — the ONE-command
  combined form when the promotion still needs its cloudExec stamp too:
  `node scripts/stamp-exec-model.mjs <id> <lane> --spec-review <sha> --provenance "<model>/<effort>"
--cloud-exec <true|false> [--env <cloudEnv>] --move ready|<waiting-state> [--blocked-by "…"]` folds
  the exec-model stamp, the cloudExec backstop, and the move into ONE master commit. Same cloudExec
  backstop as Phase 1's waiting-lane audit either way: a promotion landing in `ready/` without a
  `cloudExec` stamp gets one now (spec-pass step 4 rubric) — via the combined form above, or the
  standalone `stamp-cloud-exec.mjs <id> true|false [--env …] --reason "…"` when the promotion needs no
  fresh exec-model/spec-review stamp. For a fresh review, supply the
  [applicable review provenance](../spec-pass/references/verdict.md#provenance).
- **Approved `waiting-operator` routes / closes** — apply the operator's pick from the decision digest:
  `move-plan` to the chosen lane (or the combined form's `--move waiting-operator --unblock
<manual|decision>` when a stamp is landing in the same breath), or `move-plan <id> archive --not-built`
  with the drafted "not doing this because…" note as `--archive-note`. **When the close verdict is beyond-goal** (killed as out of scope, not merely
  superseded/stale), ALSO append one line — gist + why + link to the archived plan — to
  `docs/superpowers/plans/FOG.md` § "Out of scope" (plan 1668, via `coord-edit.mjs`). That ledger, not
  the archive body alone, is what stops the idea being re-proposed next sweep; its entries never
  graduate back (return only as a fresh mint if the goal itself is redrawn).
- **Approved epic keys** — the keys the Phase-1 report proposed for plans with no `epic:` key, applied with `edit-plan.mjs --set … --also …` as the Epics paragraph above says; nothing is keyed on the pass's own call.
- **Remaining stamps** — call spec-pass's stamp authority (frontmatter `stage`/`execModel`/`specReview`,
  and — since plan 3973 (T2) — `cloudExec`/`cloudEnv` and a lane move in the SAME commit via
  `stamp-exec-model.mjs`'s combined form above) for anything the operator wants re-verdicted on the spot.
  Supply the [applicable review provenance](../spec-pass/references/verdict.md#provenance).

**What Phase 2 never does:** run a `batch-train` (a batch folder is auto-approved at proposal — already
runnable for the operator or the drain to claim separately; board-pass curates the batch, it does not
execute the train);
touch plan WORK (writing the plan's own implementation is never in scope, only its metadata/lifecycle);
or act on anything the operator didn't approve for this round (an un-answered proposal simply carries to
the next pass's report).

---

## Rules

- Use Fable or Opus on Claude and the applicable runtime on other hosts. Keep board curation off the
  drain/executor model. Never run from a worktree. Use the coord tools for plan-body edits and moves
  in both phases.
- Phase 1 pre-authorized without asking: spec-pass stamps, promotions whose gate is **objectively met**
  (blocker archived, date passed, condition demonstrably fired), fog-sweep graduations (minting stubs
  from graduated fog patches + clearing them, step 2b), reconciling the batch folders +
  `dependencies.md`, and **batch composition** (auto-approved at proposal, standing operator directive
  2026-07-14; the operator vetoes via the report). Everything else — folds, closes, `waiting-operator`
  moves — is a Phase-1 proposal; Phase 2 acts on it only once the operator has said go, per item.
- Don't manufacture work: no fold for tidiness, no promotion on a "probably fired" condition, no
  re-speccing a fresh `specReview`.
- Cadence: weekly, or whenever unspecced stubs (including `pending-approval/`) reach ~8, or before
  forming a coord-sprint batch.
