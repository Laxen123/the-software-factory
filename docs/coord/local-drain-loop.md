# The local drain loop

> **This file IS the `/local-drain` procedure.** The slash command `.claude/commands/local-drain.md`
> is a pointer stub carrying no doctrine, for the same unattended-safety reason as its `/orchestrate`
> twin (see the note at the top of [`orchestrator-loop.md`](orchestrator-loop.md)): doctrine kept
> under `docs/` keeps future orchestration plans runnable unattended. Add doctrine here, never back
> into the stub.

This command IS `/orchestrate` with THREE modifications: (1) the Step-2 pick excludes plans the
unattended drains can take (the Claude-lane oracle, with `sol` plans folded in); (2) every
single pick is built whole by a helper and never by THIS session; (3) a runnable
execution batch is taken as one train. **Read [`orchestrator-loop.md`](orchestrator-loop.md) now and follow it
exactly** — the same operating contract, bootstrap, pace check, claim/verify/land steps, parking,
window stop, guardrails, and the same journal (`.scratch/orchestrator-state.json`: a `/local-drain`
run and an `/orchestrate` run are the same run, resumed). Everything below overrides ONLY Step 2,
Steps 3–4 and, in rule 5 of the operating contract, the choice to work a plan inline.

The concept behind this is [`subagents.md`](subagents.md) § The thin-orchestrator
doctrine; the lane stamps are [`plan-lanes.md`](plan-lanes.md) § Executor lanes and model
allocation; the eligibility stamp is [`cloud-drains.md`](cloud-drains.md) § The autonomy axis.

**Arguments** arrive through the command stub's `$ARGUMENTS` slot (this file is READ, not expanded —
take them from the stub's invocation) and pass straight through to `/orchestrate`'s argument slot: a
budget override such as `--dispatch-ceiling 70`, or a plan-id allowlist. An allowlist here
INTERSECTS with the local-only filter and the merged pool; it never widens either.

## Why this filter exists

Scheduled unattended drains can only take plans stamped `cloudExec: true`
([`cloud-drains.md`](cloud-drains.md) § The autonomy axis; the roster is the `/ready-plans`
command); the unattended Claude-lane drain requires the stamp. A live local session is the scarce
resource: spend it on the plans ONLY it can run, and leave every unattended-eligible plan to the
scheduled drains.

## The chat name

The operator tells sessions apart by their chat name, so this session names its own chat after the
plans it holds. This applies under all three modifications. The command, and when to skip it, are in
`coord/skills/rename-session-step.md`. <!-- dangling-ok: the adopting project owns its rename step --> A project without that page skips this section.

**The name.** `Drain: <id>+<id>`, for example `Drain: 8543+3123`: the ids of the plans whose claim
THIS session holds, in the order claimed. It is `Drain` alone when the session holds none. A batch
gives each member's id, never the batch slug. A plan that waits for a long run or for a fresh helper
stays in the name, because its claim is still held.

**When to rename:**

1. As the first action, before Step 0: `Drain`, or the plans it still holds when a run is resumed.
2. Right after a claim succeeds, for a single plan or a batch: add the id or ids.
3. Right after a plan lands, is parked or has its claim released: take its id out. A derailed batch
   member leaves the name at once. The others stay until the batch lands.

**Rules:**

- **Build the name from this session's own claims.** After a context summary or a resume, go through
  the journal's `in_flight[]` and keep the plans for which
  `node scripts/claim-plan.mjs status <id>` prints `youAreHolder: true`. Another session can use the
  same journal, so an entry there is not enough.
- **Only this session renames.** Its helpers never do.
- **A failed rename never stops or delays the drain.** Go on, and try again at the next change. Use
  the page's clipboard fallback at most once, at the start: later nobody may be watching, and it
  would overwrite the operator's clipboard.
- **The operator's own name wins.** Look at the current name before each rename, as the page says.
  When the operator has named the chat during the run, stop renaming for the rest of the run.

## Modification 1 — Step 2 (pick) runs the local-only filter

At EVERY Step-2 iteration, instead of the bare `node scripts/queue-drain.mjs`, run:

```bash
node scripts/heal-main.mjs
node scripts/plan-store-ref.mjs refresh --main
node scripts/queue-drain.mjs --local
```

The filter runs the oracle (`queue-drain.mjs`, `--lane claude`; `sonnet` and `fable` are accepted
aliases for the same pool) and partitions its `eligible[]` by the plan file's `cloudExec:` stamp. A plan is unattended-eligible
if and only if it is stamped `cloudExec: true` — the unattended oracles' primary gate. `false`,
unset, or no frontmatter at all means only a local session can run it.

**Never inline this read again.** An earlier version was an inline script whose stamp read sliced a
fixed number of leading BYTES from each plan file; since plan frontmatter leads with a
multi-sentence summary, `cloudExec:` routinely sat past that window and read as `unset` — about a
third of the offered plans were misread on one board, some of them unattended-reserved plans handed
to a local session. The filter reads through the same frontmatter reader the oracle uses.

The JSON on stdout carries these buckets, plus a `warnings[]` list (also echoed to stderr):

| Bucket                          | Meaning                                                                                                                    | Claim from it?                        |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| `localOnly[]`                   | Locally-executable singles, each carrying the stamp actually read (`"false"`, `"unset"` or `"no-frontmatter"`)             | **Yes** — the only single-plan source |
| `localBatches[]`                | Execution batches every member of which is takeable right now                                                              | **Yes, first** — see below            |
| `droppedCloudEligible[]`        | Singles stamped `true` — they belong to the scheduled drains                                                               | Never; informational                  |
| `droppedCloudEligibleBatches[]` | Batches every member of which is stamped `true`                                                                            | Never; informational                  |
| `staleDropped[]`                | The offered plan is absent from the plan-store snapshot (or, in a tree read, vanished from disk): another session moved it | Never; the next iteration re-reads    |
| `unreadable[]`                  | NOT a race: the plan could not be read (a store read error, or on a tree read a wrong working directory or permission)     | Never; report it as a defect          |
| `skippedBatches[]`              | The oracle's own withheld trains, each with the member that withheld it                                                    | Never; report it                      |

Pick from `localOnly[]` only, value-ranked exactly as `/orchestrate` Step 2 says (unblockers first,
then cheap high-confidence wins, then window fit). The
stamp each entry carries is what the end-of-run "unstamped" list is built from. A non-empty
`unreadable[]`, or any `warnings[]` line, is a defect to report in the run summary — never shrugged
off as queue churn. Re-run the filter on every iteration: the queue shifts as sessions land, stamp
and file.

**Stamps come from the plan store, not MAIN's folders** (plan 8086). When the oracle reports
`planSource: "plans"` (every normal run), the filter takes a supplied stamp as given and reads a
missing one from the same plan-store snapshot that supplied the offer, for singles and for each
batch member alike. It never looks in MAIN's numbered lane folders (`4.ready/` and so on), which
are a generated view that may be stale or missing. A plan that moves after the snapshot is caught at
claim time. The disk checks (`ENOENT` on a vanished file, the wrong-directory diagnostic when the
plans root does not resolve) apply only to a tree read, such as `--ready <dir>`.

**Run it from the MAIN checkout** (where the orchestrator operates), after bringing MAIN up to date
with the two commands above: MAIN is a detached fast-forward mirror, so `git pull` refuses there
("Cannot fast-forward to multiple branches") and a hand `git merge` is blocked by the worktree
guard. `heal-main.mjs` fast-forwards it, and `plan-store-ref.mjs refresh --main` rewrites the plan
folders (a `view-busy` answer means another session is refreshing; retry shortly). A bare
`git fetch` is NOT enough for the code the filter runs. The procedure is
`docs/runbooks/shared-git-safety.md` § Bringing MAIN up to date (/pull). <!-- dangling-ok: the adopting project owns its MAIN mirror procedure -->

**Heavy-model gate.** The Claude lane is orchestrated by an Opus-class session, so pick a
`lane: "claude"` entry ONLY if the running session's own model is heavy-tier. A cheap-tier session
skips every entry and notes ONCE in the end-of-run summary: "session model below the heavy gate;
N plans waiting". Never hand an `orchestrator-held` or `sol` pick to a cheap-tier helper as a
workaround: Modification 2 names the model for each pick.

**`localBatches[]` — if a train is runnable you MUST take it.** The filter also partitions the
oracles' runnable batches, in both lanes, so every host × lane combination has an automated batch
path. Each entry is a proposed execution batch every member of which is takeable right now (it
carries its slug, lane, members, their slugs and paths, the mutation-banner bit, each member's
`cloudExec` stamp, `rankedBy`, priority and cost). This bucket exists because a batch-held plan is
deliberately ABSENT from `eligible[]` — the solo-claim hold that stops the fastest claimer from
dissolving a train — so without it, a grouped pair would be invisible here and executable by
nothing.

**A train is never passed over.** When `localBatches[]` is non-empty, take its FIRST entry before
picking any single plan. The array is already ordered by each train's BEST member under the exact
ranking single plans use (`rankedBy` names that member), so the first entry outranks `localOnly[0]`
by construction: a batch rides the priority of its best member, and "the next plan I would have
picked is batch-held" means the train IS the next unit of work. Do not re-rank batches yourself, and
never claim a train partially.

A batch whose members DISAGREE about `cloudExec` is offered here anyway, with a
`MIXED cloudExec BATCH` warning. It can never be runnable in the unattended lane (an unstamped member
is excluded before the batch gate), so withholding it locally too would leave it unexecutable
everywhere. Report the warning and take the train.

**`execModel: sol` plans appear here too**, folded into the same bucket — the oracle admits them
lane-agnostically, and there is no separate `sol` value for `--lane`. Execute a claimed `sol` pick
per Modification 2: an Opus helper decides and `codex exec` writes. (The one environment
that refuses `sol` — an unattended sandbox with no route to the codex API endpoint — is irrelevant
here, since this is the LOCAL drain.)

**An empty `localOnly[]` with a non-empty `droppedCloudEligible[]` is SUCCESS, not a reason to
widen.** Report "local-only queue empty; N unattended-eligible plans left for the scheduled drains"
and proceed to `/orchestrate` Step 7. Never fall back to draining unattended-eligible plans under this
command. The same holds for `droppedCloudEligibleBatches[]`.

## Modification 2 — a helper builds every single pick, this session never does

This session orchestrates. It never builds a claimed plan itself, whatever the plan's size or lane.
The one exception is a single step a helper hands back because no helper can do it (step 4).
The dispatch verdict in the pick JSON and the claim print (`claudeLaneDispatch`) decides only which
model builds it. A single pick and a batch member follow one rule
(`coord/skills/batch-train/SKILL.md` § 4):

| Pick                                                    | Helper    | Model    | What the helper follows                                                            |
| ------------------------------------------------------- | --------- | -------- | ---------------------------------------------------------------------------------- |
| `whole-plan-worker`                                     | `builder` | `sonnet` | The plan and its execution notes                                                   |
| `orchestrator-held`, a coordination-spine plan included | `builder` | `opus`   | `coord/skills/batch-train/references/thin-orchestrator.md`, as a session would     |
| `execModel: sol`, with or without execution notes       | `builder` | `opus`   | `coord/skills/pickup-plan/SKILL.md` § 8.7: the helper decides, `codex exec` writes |
| A batch member                                          | `builder` | as above | Modification 3                                                                     |

A coordination-spine plan never goes to a Sonnet helper (the plan-1704 gate). On a host without
`builder`, read it as that runtime's own plan helper.

1. **Look for the helper before the first claim.** When the Agent tool does not list `builder`,
   follow the project's order for a missing helper type, without its last resort of working inline:
   `docs/runbooks/helper-definitions.md` § When the Agent tool does not list a type. <!-- dangling-ok: the adopting project owns its helper definitions -->
   When no helper can be started, claim nothing more, give a plan already claimed back
   (`node scripts/move-plan.mjs <id> ready`, then `node scripts/release-claim.mjs release <id>`),
   and report it in the end-of-run summary.

2. **Claim and cut with the same deterministic tools**, never by hand:

   ```bash
   node scripts/claim-plan.mjs acquire <id> --slug <slug> --dispatch-mode orchestrate-worker --model-id <the helper's model>
   node scripts/cut-worktree.mjs <slug>
   ```

   As in `/orchestrate` Step 3, also pass the item's mutation-banner value through the claim tool's
   own flag for it, and tell the helper when the result says `adopted: true`.

3. **Brief and dispatch** as in `/orchestrate` Step 3: its brief, its subject-context line, its
   budget + yield block, the model written on the dispatch. Change the brief's status line to
   `status ∈ {completed, blocked, needs_decision, yielded, session_step}` and add step 4's first
   paragraph. For an Opus helper also add:
   - It makes the calls the plan needs. It writes each one into its own plan's body as it makes it
     (`node scripts/edit-plan.mjs`, and no other coordination doc) and lists it in `notes`. It
     returns `needs_decision` only for a real fork.
   - It hands bulk work to cheaper helpers of its own where its tool list offers the Agent tool,
     and otherwise does that work itself.
   - For a `sol` pick it sizes each writer's brief to a run that ends inside one foreground call. A
     longer writer run is a `session_step`. If the SAME gate or review finding comes back unfixed
     after two consecutive rework rounds on that lane, it finishes that one finding on the ordinary
     lane and records the switch in the plan body, naming the finding. A round that shrinks or
     changes the finding set keeps the plan on its lane, with no round limit.

4. **`session_step` is the one status for what a helper cannot do.** It means: everything up to the
   step is committed and pushed, the tree is clean, and the next step is one of these four: a run
   that outlives the helper's turn; a nested helper it cannot start (an independent second read, the
   judge of a live check, a per-item bulk read the plan gives to a cheap model); publishing a page
   or a doc; one edit the harness refused it. The helper returns `what`, `command` and `cwd` (or
   `briefs`), `done_when` and `next`.

   This session verifies the push as for `yielded`, does exactly that step and nothing more, and
   then sends a FRESH helper on the same model with `next` and the result. A long run starts in the
   background, under `/orchestrate`'s guardrails and the project's own procedure:
   `docs/runbooks/long-running-dispatch.md` § Running and watching a long job. <!-- dangling-ok: the adopting project owns its long-run procedure -->
   A tool that refuses to start on this machine is never overridden on this session's own
   authority: use the reason the plan gives, or park the plan. Write the command, its log and
   `done_when` into the journal's `in_flight` entry, let no helper work in that worktree while the
   run is going, and go on with other plans. A `session_step` is neither a yield nor a fix attempt,
   and a waiting run does not count among the helpers in flight.

5. **Fold each return** per `/orchestrate` Step 4. Apply the project's ownership and approval rules
   before forwarding a question. Resolve clear cases yourself, including repeated cases covered by
   an earlier decision. Verify what the supported tools can do. When the outcome is clear but the
   tool cannot apply it, record the technical blocker and continue. Keep actual operator choices
   and missing approvals for the Step 7 report unless a delay would cause harm or loss of work.
   This session answers `needs_decision`, triages the
   findings, checks the diff against its scope and sends the independent verifier for a data-writing
   plan. A red gate or a must-fix finding goes to a fresh helper, never fixed here, within that
   step's two tries per cluster. So does a land conflict, with the seam's documented recovery in the
   brief. The helper of a coordination-spine plan returns the findings of its first review round
   unfixed: this session decides the answer to each, and a fresh Opus helper writes it.

6. **Several plans at once.** Every pick counts toward the workers-in-flight limit of `/orchestrate`
   Step 1, each in its own worktree. The data-write rule of Step 2 and the landing queue are
   unchanged.

7. **Land deterministically:** `node scripts/done-worktree.mjs <slug>`, NEVER the deploy flag, and
   never a detached `--wait`. Record the land in the journal (`plans_landed` and `pending_deploy`)
   with a `lane: "claude"` (or `lane: "sol"`) note. The end-of-run summary has one line per plan:
   the model of the helper that built it, and every step or edit this session did itself, with the
   reason.

8. **Window accounting.** Run the Step-1 pace check before every pick. At `hold`, a plan in flight
   still gets its next helper. At `stop`, follow `/orchestrate` Step 6, and leave a plan whose run is
   not finished with a handoff note in its body as well as its journal entry.

## Modification 3 — a `localBatches[]` pick executes as ONE train

A batch is one worktree, one review, one land, with the member plan files staying separate. Claim it
as a UNIT — never member by member, which is exactly the dissolution the solo-claim hold exists to
prevent:

```bash
node scripts/claim-plan.mjs batch <id1> <id2> ... --slug <batch-slug> --dispatch-mode local-drain-inline --model-id <this session's own model id>
```

The batch claim is all-or-release across every member's claim reference (one per member; see
[`claims.md`](claims.md) § All-or-nothing for a multi-item claim). It stamps the batch folder's
`batch.md` as `status: claimed`; each member's claim records the batch, which is the membership
record (plan 5741 retired the `manifest.json` file). NEVER pass `--force` or `--stub-ok`.
If the batch claim loses a race, fall back to a single-plan pick from `localOnly[]`. Then cut ONE
worktree with `node scripts/cut-worktree.mjs <batch-slug>` and run the members back to back in it.

**One train; dispatch by each member’s canonical lane first.** Invoke `batch-train` as part of this iteration. Read each member’s frontmatter through `resolveExecLane`: Sol always gets a fresh Opus car (`model: "opus"`) using `pickup-plan` § 8.7 Sol substitution, even with execution notes. Claude keeps its dispatch verdict (Sonnet for whole-plan-worker, Opus otherwise). Neither the batch pick nor the batch claim prints a member's verdict, so work it out from the member's body by the rule of `scripts/coord/claude-lane-dispatch.mjs`: a body that names a coordination-spine path, or has no `## Execution notes for the drain`, means Opus. All-Sol and mixed trains use the same composition test. Every car carries its member’s full scope, the other members’ files as forbidden, and the verbatim self-yield block. Only the conductor claims, cuts the shared worktree, reviews, releases and lands. Finish each car and all its writer processes before starting the next. Pass the parent’s actual coordination identity only into bounded child command trees per `coord/skills/codex-runtime.md`, never copy a remote holder identity. Record a Sol fallback per member; switching lanes never resets the at-most-two fix-attempt or self-yield budgets, and the solo unlimited-changing-findings allowance does not apply in a train. Derail when the remaining attempts cannot complete the member. Under this command the conductor's optional own-fix pass (`batch-train` step 6) goes to one fresh helper instead, inside the same two-attempt bound. A car's `session_step` is handled as in Modification 2 step 4, and the next car waits for it.

Order the members by risk (shakiest last, unless another member depends on it), prefix
every commit subject with `<id>: `, keep each member's commits contiguous, push after every commit,
and run the gates each car's diff touches between cars. Derail a member with
`node scripts/move-plan.mjs <id> <matching waiting-* lane>` followed by
`node scripts/claim-plan.mjs derail <id>` (the single atomic reconcile), then CONTINUE with the
remaining members. Close ONCE: one review over the surviving combined diff, one `record-review.mjs`,
one `node scripts/done-worktree.mjs <batch-slug>` — never per-member lands. Journal the land with a
`unit: "batch"` note and one line per member (landed or derailed).

Parking is unchanged: a fork only the operator can resolve is parked
(`node scripts/move-plan.mjs <id> waiting-operator --blocked-by "…"`, or `waiting-grill` with a
`## Grill questions` section — see [`plan-lanes.md`](plan-lanes.md)), and the loop continues. The
heavy model does not upgrade "I could guess" into authority it does not have.

## Boundary notes

- An **unset** `cloudExec` counts as locally executable (the unattended oracles exclude unstamped
  plans too), but list every unset plan you land under "unstamped" in the end-of-run summary — a
  review-pass stamp might have made it unattended-eligible, and that stamping debt should stay
  visible to the operator. A `"no-frontmatter"` entry counts as unstamped too, and additionally says
  the plan FILE is malformed (no leading `---` block): report it as such, not as ordinary stamping
  debt. The stamping rubric itself: [`cloud-drains.md`](cloud-drains.md) § The cloudExec stamping
  rubric.
- The eligibility authority stays `scripts/queue-drain.mjs` (`--lane claude`) plus
  the plan file's `cloudExec:` stamp. If a verdict looks wrong, that is a stamping question for a
  review pass — never restamp or hand-edit frontmatter from this drain.
- `/orchestrate` itself still works `orchestrator-held` and `sol` picks in its own session or task by
  task. Sending every pick whole to a helper is a `/local-drain` override.

History: until 2026-10-06 (plan 4551) the Claude lane was two lanes, `sonnet` and `fable`.
