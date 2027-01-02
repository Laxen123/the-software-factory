# Plan lanes

When several agents work the same backlog at once, "what is the state of this work item" has to be
answerable by every agent, every human, and every scheduler tool without a round trip to whoever
last touched it. A separate status database — a table of item IDs and states, updated alongside the
work itself — solves that only until the two disagree: a crash, a race, or a forgotten update leaves
the tracker claiming one thing while the filesystem says another, and every reader downstream
inherits the lie. The failure this design prevents is exactly that: two agents both believing an
item is theirs to start, or a scheduler offering an item nobody has actually finished gating,
because the record of "where is it" drifted from the thing itself.

The fix is to keep lifecycle with the work record. A unit of work is plain text with a small
metadata header (frontmatter) and exactly one **lane**. The authoritative snapshot presents that
lane as a directory path to existing tools; a familiar local folder view is only a projection.

## Plan record authority

Before store activation, proven absence of the whole `refs/heads/coord/plans` ref permits the
legacy pinned master tree. Once ready, the ref owns plan records and the full board metadata;
sessions and batch support documents retain their existing master destination. An incomplete
import, malformed store, failed fetch or missing individual record never falls back to a legacy
file. The ref constant is owned by `scripts/coord/coord-refs.mjs`.

Use `node scripts/plan-store-ref.mjs list`, `read <id/key/path>` and `status` for current JSON
reads. Results report the source, snapshot SHA and separately pinned policy SHA.

- `list` finds plans. It prints `key`, `id`, `basename`, `path` and `statusFolder` for every plan in
  every folder, archive included, and opens no plan body while the record index is current. An id can be
  null or belong to several archived plans, so tell plans apart by `key` or `path`.
- `list --status <folder>[,<folder>]` keeps those folders only, all read at one snapshot.
- `list --status <folder>[,<folder>] --full` prints the whole records of those folders, `text` and
  `metadata` included.
- `read <id/key/path>` prints one whole plan. Summaries, frontmatter, markers, acceptance lines and
  close-outs are plan text, so take them from `read` or `--full`, never from the short list.
- The current Status is rendered into the text that `read` and `--full` print. The short list carries
  the lifecycle folder and no Status.
- `list --full` with no `--status` prints every plan ever written, over 200 MB in a store of 9,000
  plans. Do not save it to a file. Pipe it to the program that needs it, or narrow it by folder.

**Taking a newer kit (plan 9313, 2026-12-29).** `list` used to print whole records. A program that reads
`text`, `metadata`, `originalPath` or any other field besides the five above from `list` now needs
`--full`. `read` and the JavaScript `readPlanSnapshot` API are unchanged.

API readers pin `readPlanSnapshot` and use its `readPlan` / `listPlans` or virtual legacy-path IO;
explicit historical commits (`--historical-ref <sha>`) keep their historical meaning. IDs retain
leading zeros; ambiguous historical IDs require an exact key or original path. Support documents
are not plan records. Mint, body edits, moves and stamps use their existing owning tools and
publish one plans-ref commit, with no master plan commit. The existing ID-floor ref is separate.

`node scripts/plan-store-ref.mjs refresh --main [--dry-run] [--repo <checkout>]` renders the
familiar plan tree and board in MAIN only. Successful writes refresh this view, and SessionStart
starts one background refresh that it does not wait for (a failure surfaces on the next start);
code worktrees read authoritative snapshots without generated dirt. Refresh preserves local and
staged edits, reports conflicts, and never writes view edits back to authority. Until the host
retires tracked projections, generated MAIN dirt must never be hand-staged or merged into the
store. A failed refresh does not undo a successful authoritative publication.

A move (`move-plan`) or body edit (`edit-plan`) is one record write: one store snapshot per run,
one read of the claims and the landing queue, and a publish that rebuilds on a moved tip and
retries for up to five minutes instead of failing when another session wrote first. The refresh
after it touches only the changed paths, the board and the four lanes the browsed view groups into
subfolders (`ready/`, `in-progress/`, `waiting-operator/` and `waiting-date/`) when the view shows
the tip the write built on. Every lane-door gate still runs on that snapshot, unchanged (plan
6083). Landed mail-request plans show in `mail-reply/` under the waiting-operator view folder, or in
the top-level view folder that `planStore.mailReplyFolder` names.

**Store layout (plan 6315).** The ref holds `manifest.json` (schema, record keys, receipts and the
frozen import fingerprint), one `records/<key>.json` per plan, `metadata/board.md`,
`metadata/board-sessions.json` and `metadata/record-index.json`. The index is derived: per record
its blob id, path, original path and id. A load lists `records/` once, trusts each index entry
whose blob id matches, and opens only the records whose entry is missing or stale (an older writer
changed them and left the index alone). Every write by current code saves the repaired index.
Deleting the index loses nothing: the next load rebuilds every entry and the next write saves it.
It sits outside `records/` on purpose: an older loader lists `records/` strictly and never lists
`metadata/`, so older checkouts and cloud drains keep reading and writing the store unchanged.

A record's body opens on first read. Path, folder and id come from the index, so listing,
resolving and board matching open nothing; the live lanes open together on the first body read,
and archived records open one at a time until eight have opened, after which the rest of the
archive opens in one call. The whole-store rules (unique keys, a blob for every key, the
`records/` listing equal to the manifest, unique paths, safe paths) run over the index on every
load; the per-record rules run whenever a record opens, which includes every record a write
changes. Writers on one machine take a publish turn: a lock file in the shared git directory,
held for one attempt (read the tip, build, push). It only delays a writer, for at most a minute,
and a dead or stale holder is set aside; a writer on another machine still meets the push lease.

Claim projection publishes the session before plans/board and retains its claim on partial
failure. Resume the original claim command with `--resume-projection`; do not reacquire blindly.
Full board and stored session Status derivation is a separate phase. During import, readiness is
also distinct from the host's `phase2Complete` marker: retain source hashes, code-land and tail
evidence and resume the failed manifest stage. An archived migration plan alone is no proof that
its cutover tail completed. Adoption never activates the authority merely by copying these tools.

## The lane set

| Lane                     | Meaning                                                                                                                                                                                                                                                                                                     | Who may pick it up                                                                                                    |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| **drafts**               | The operator and a session are still discussing a choice.                                                                                                                                                                                                                                                   | Nobody. Only the session in discussion may edit or move it.                                                           |
| **resting** (unapproved) | Default landing spot for a freshly authored item. Not yet reviewed for framing, scope, or cost.                                                                                                                                                                                                             | Nobody, by default — see below.                                                                                       |
| **ready**                | Released: reviewed enough to hand to any worker, including an unattended one. Nobody is currently working it.                                                                                                                                                                                               | Any agent or scheduler.                                                                                               |
| **in-progress**          | A worker holds the claim lock (see `claims.md`) and is actively executing, or is paused mid-execution.                                                                                                                                                                                                      | Nobody else — it is held.                                                                                             |
| **waiting-blocked**      | Blocked on a _named_ upstream item landing first.                                                                                                                                                                                                                                                           | Whoever clears the blocker, or a promotion job once it lands.                                                         |
| **waiting-operator**     | Blocked on a human decision or a manual action only a human can take. Cost alone is never a reason to sit here. Work that needs only a session on the human's machine is not such an action: a cloud hand-back sends it to ready with `move-plan <id> ready --local-leg` (one cycle of `cloudExec: false`). | The human who owns the decision.                                                                                      |
| **waiting-date**         | Blocked on a calendar trip — including a recurring item whose entire job is to fire on a cadence and never leave this state.                                                                                                                                                                                | `node scripts/coord/date-status.mjs --promote` once the date arrives (the spec sweep runs it every cycle; plan 6673). |
| **waiting-condition**    | Blocked on an external condition that **may never occur**. This is the one lane where "nothing ever happens" is an acceptable, planned-for outcome.                                                                                                                                                         | Whoever picks it up if the condition fires.                                                                           |
| **archive**              | Shipped or closed. Terminal.                                                                                                                                                                                                                                                                                | Nobody — it is done.                                                                                                  |
| **parked** _(optional)_  | A deliberate long-term freeze: alive and resurrectable, but explicitly not being worked and excluded from every scan (no scheduler sees it, no lint enforces its shape). Distinct from `archive` (not terminal) and from `waiting-*` (nothing is actively watching for it to un-block).                     | Nobody, until an explicit un-park move.                                                                               |

Only a session talking with the operator may file a draft with `--draft` or move a plan into or out of `drafts/`. Use one bullet per open choice under `## Still open with the operator`. Record each settled decision with its date and remove its bullet. In the turn that settles the last choice, move the plan to `pending-approval/`. A plan with no open choices goes straight there. A spec pass, board pass, drain or landing tool never files or moves a draft. The board pass lists drafts. Local interactive Claude sessions show drafts unchanged for 48 hours once a day, without moving them.

An item moves between lanes only through a small set of sanctioned moves — promote, claim, block,
unblock, park, archive — each of which is a single atomic operation that updates the record's
`statusFolder`, virtual path and header in the same step. There is no "set status to X" write
that leaves the file sitting in the wrong directory; state and location change together or not at
all. A lint sweeps the whole tree on every push and refuses a file whose header contradicts the
folder it sits in (for example, a "reviewed" stamp on a file still resting in the unapproved lane).

**One owner of lifecycle facts: the typed plan record.** Every lifecycle fact a tool routes on (stage, spec review, lane stamps, cost banner, Blocked-by, unblock marker, grill questions) is read through one typed record, `readPlanRecord` in `scripts/coord/plan-record.mjs`, which parses the stored text and keeps no second copy. The same module holds the one lane-entry predicate (`admissionBlockers`), the residency check for an item already in a lane (`residencyBlockers`) and the table of which stamp tool owns which lifecycle stamp key (`LIFECYCLE_STAMP_OWNERS`). Movers, the mint, the land's promoter and the scheduler ask it; prose editors refuse to change an owned stamp and point at its stamp tool. Markers a move sets (the Blocked-by line, `unblock:`) are not stamps: they stay editable, and the lane-entry gates judge them at the next move. Adding a gate there adds it to every writer at once.

**The concrete folder names.** The shipped tools spell the lanes as directories under the plans root:
`drafts/` (under discussion), `pending-approval/` (resting), `ready/`, `in-progress/`, `waiting-blocked/`, `waiting-operator/`,
`waiting-date/`, `waiting-trip/` (the waiting-condition lane — see § waiting-trip),
`waiting-grill/` (a question only a human can answer, whose answer is _content_ the item needs
before it can be fully specified — see § Grill at spec time), `archive/`, and `parked/`. The plans
root itself holds no items, only the lane folders. `ready/` means exactly "nobody is on this"; an
`in-progress/` item is normally backed by a live claim, but an unattended session may also hold one
claim-less, identified by a marker line in its body naming the branch it is building.

**Optional category subfolders.** A lane may hold ONE optional level of lowercase category
subfolders (`<lane>/[<category>/]<item>.md`), purely so related items clump when a human browses the
tree. The lane is always the first path segment and the only one that carries meaning: every gate,
stamp, board row and drain decision keys on it alone, and a category folder carries no semantics
whatsoever. Categories are never auto-assigned (a fresh mint lands flat; grouping happens only on an
explicit move to `<lane>/<category>`), two levels of nesting is a lint error, and `archive/` stays
flat, because the land always archives to `archive/<basename>` and a category there would diverge
from where the next land puts its file. Board and index references carry the real relative path, so
a link resolves in any editor. Every enumerator — the index builder, the drain oracle, the board
lint, the stamp reader — walks the tree through ONE shared walker. Never hand-roll a non-recursive
directory scan of a lane: an item in a subfolder then silently vanishes from that one surface with
no error anywhere, which on a coordination surface is worse than a crash.

**Recurring items re-file instead of archiving.** An item whose whole deliverable is running on a
cadence declares `heartbeat: <days>` in its frontmatter. On land, the landing spine re-files it to
`waiting-date/`, bumps the date on its blocked-by line by that many days, and stamps a last-run
status line, instead of archiving it. Without the key a recurring item archives and is then re-filed
by hand, and the archive-consistency lint fires on every push in between. A heartbeat plan's date is
the line-start `**Trip-date:**` line (the one `node scripts/coord/date-status.mjs` reads and `--promote`
keeps when it releases the plan). The browsed view shows these items in a `recurring/` subfolder of
the lane, except one that names its end in `heartbeatUntil: "<what ends it>"`; the store path and the
lane name `move-plan` takes stay `waiting-date`.

## waiting-trip

`waiting-trip/` is the concrete folder for the waiting-condition lane, and it is the only lane
whose contract is _may never fire_. Every other waiting lane has a tracked release valve — a named
upstream item lands, a human answers a marker, a date arrives — and without one of its own this lane
becomes a magnet for quiet deferral: work nobody re-evaluates, sitting behind conditions nobody
tests. Keep it honest:

- **Use it ONLY when doing nothing is the correct default** — the work becomes worth doing _only
  if_ an external condition recurs, and the user-facing surface is already protected (or the issue
  may genuinely never happen). Good fits: a bug class that may not recur behind an existing guard;
  an arm only worth building once enough cases accumulate.
- **Work that is definitely needed, with only its timing deferred, does NOT go here.** File it by
  what actually gates it: `waiting-blocked/` (a named upstream item), `waiting-operator/` (a human
  action or decision), `waiting-date/` (a calendar trip), or `ready/`.
- **Tells that you are mis-filing into this lane:** the body says the work "is needed eventually";
  the condition is a soft "re-evaluate in a few months"; or the real gate is a sibling item landing
  or a human go-ahead. Watch for **circular** preconditions too — a trip condition that waits for an
  output the item itself produces is never satisfiable by waiting.
- **Every item here states, in one line, why never firing is an acceptable outcome.** If you cannot
  write that line, it is not a trip item — re-file it.

**The `tripCheck:` marker** is the lane's release valve. Every item carries one single-line
frontmatter scalar, in one of two forms:

- `tripCheck: manual — <who would observe it, and where>` — a human-observed trip (a sighting in
  production, a user report, a decision only a person can make). Never executed; reported as
  `manual`.
- `tripCheck: '<shell command>'` — a command-form probe. **Exit 0 means TRIPPED, exit 1 quiet,
  exit 2 or higher a probe error, and running out of time a probe timeout** (chosen so a plain
  `grep -q <pattern>` already exits 0 on a match). The command must be read-only, local, fast, and
  rooted in the repository — never a path under an ignored scratch directory (it is not committed)
  and never a network call (a reachability check is a manual trip, not a command one). Quote it as a
  single-quoted YAML scalar (double any literal `'`); the reader deliberately never comment-strips
  this key, so a literal `#` inside the command survives.

A command-form item whose probe is structurally slow may stamp its own budget,
`tripCheckTimeoutMs: <ms>`, beside the marker. Defaults, clamp bounds and total-run budget come from [trip-status.mjs](../../scripts/coord/trip-status.mjs) `PROBE_TIMEOUT_MS`, `TRIP_CHECK_TIMEOUT_CEILING_MS`, `TRIP_CHECK_TIMEOUT_FLOOR_MS` and `TOTAL_RUN_BUDGET_MS`. Out-of-range values warn and clamp; malformed values fall back rather than crashing. Raising one item's budget cannot overrun the shared **total-run budget**: a row whose turn comes after the budget is spent never runs and reads `budget-exhausted`,
and a row that does start gets the smaller of its own budget and what is left.

`node scripts/trip-status.mjs [--timeout-ms <n>] [--total-budget-ms <n>]` walks the lane (category
subfolders included), runs every command-form probe with its hard timeout, captures the exit code
only, and prints one row per item: TRIPPED, quiet, manual, probe-error, probe-timeout, no-marker,
budget-exhausted, or moved (a sibling re-filed the item mid-run; re-running settles it). It exits
non-zero when at least one item TRIPPED, so a board-wide review pass runs it and treats a tripped
row as a promotion candidate instead of eyeballing the whole lane. **Probe-error and probe-timeout
are different readings and must not be conflated:** an error is a genuine fault in that item's own
command and wants fixing; a timeout means the command needed more time than it was given — raise
that item's `tripCheckTimeoutMs`, or re-probe on the spot with `--timeout-ms`. A `no-marker` row is
an item missing its stamp: add one.

## Plan naming

New items have the basename `NNNN-<Category>-<slug>.md`, without a lane marker. Existing
`SOL-` and `FABLE-` names stay valid; executor lane lives in frontmatter only, and nothing
reads lane from a name (see § Executor lanes and model allocation). The name matters because
it is load-bearing far beyond display: once an item is
claimed, its branch, landing-queue slug, claim record and worktree directory all key on the
basename.

- **The category is a closed taxonomy, enforced at mint.** The project lists its categories in
  `coord.config.json` (`planCategories.allowlist`); the mint tool hard-fails an unknown category and
  prints the valid set. An empty allowlist means "no category gate". The gate is forward-only for
  claimed items: an existing basename off the allowlist stays valid for every move, edit and land
  tool, and an `in-progress/` item is never renamed.
- **Unclaimed items may be renamed to conformance at sweep time**, because nothing downstream keys
  on their name yet. The rename path is one tool call:
  `node scripts/move-plan.mjs <id> [<lane>] --rename <new-basename>`. With no lane it is a pure
  rename (the body carried over byte-identical);
  with one it renames and re-files in the same commit, and either way the file move and the index
  resync ride ONE pushed commit with no guard override and no hand git. It refuses — before any move,
  and `--force` waives none of these — a held claim (including your own), a source or destination of
  `in-progress/`, `archive/` or `parked/`, a basename collision, and a name that breaks the grammar.
  Never rename by hand with a guard override: that is the failure the tool exists to end.
- **Hard versus soft.** The rename gate REFUSES on the `.md` extension, a path separator, the
  `<id>-[<LANE>-]<Category>-<slug>.md` shape, an id that no longer matches the item being renamed, a
  category outside the taxonomy, and the shared slug charset (deliberately permissive, since slugs
  legitimately carry camelCase code identifiers). It only WARNS on conventions no string check can
  judge — for example, whether an item is single-scope. A project that wants a scope token (a region
  code, a subsystem stage) as the first slug token configures it under `planNaming` in
  `coord.config.json`; the gate then warns on a token that is the wrong SPELLING of a known one,
  naming the code to use, and the review checklists enforce the convention itself. A convention
  that is widely unenforced in the live corpus stays soft: a hard gate on it would refuse renames
  that fix something else while tripping over an orthogonal rule.

## Why a fresh item rests, rather than going straight to ready

An item minted under time pressure — typically written mid-execution of some other task, by whatever
agent happened to notice the gap — carries **framing debt** by default: the wrong file named, the
wrong scope drawn, a dependency nobody checked. That debt is cheap to catch with one review pass
before any worker touches the item, and expensive to discover after an unattended worker has already
spent a session executing the wrong thing.

A fresh plan in `pending-approval/` rests unreviewed, with no pressure on the minting agent to route it anywhere
same-session. There is exactly one **normal exit**: a review pass (below) reads the item, verifies
its claims against the current state of the repository, and either stamps it reviewed and routes it
out, or sends it back with what is wrong. The minting agent may still short-circuit this — pick the
item up immediately, or promote it directly if it is already fully specified — but that is an
explicit override, never the default path. Because nothing forces same-session routing, an item can
rest safely for arbitrarily long with zero cost to anyone; the review pass, not a deadline, is what
moves it.

## Frontmatter keys that matter

A handful of header keys are what a _machine_ — a scheduler, a lint, an unattended worker pool —
actually reads to make a routing decision. Free-form prose in the body is for humans; these are for
tools:

- **priority** — a coarse tier a scheduler drains in order, highest tier first, first-in-first-out
  within a tier. Nothing preempts a job already running.
- **executor-model lane stamp** — which executor lane runs this item (`claude`, where a heavy
  reasoning model orchestrates and dispatches cheap helpers by the dispatch rule, or `sol`). Set once,
  at review time, so an unattended dispatcher never has to guess which capability class an item
  needs.
- **stage / review stamp** — has this item passed the review pass yet ("stub" vs "reviewed"), and a
  hash pinning which body sha the last review actually looked at, so a body edit made after the
  stamp is visibly unreviewed again.
- **cloud-eligibility** — can this item run inside a fully unattended, sandboxed worker with no
  human present, or does it need an interactive session (a decision only a person can make
  mid-execution, a credential only a live session holds, and so on).
- **blocked-by** — mandatory in every `waiting-*` lane, naming the plan id, operator decision, date,
  or condition that gates the item. A live blocked-by line is only legal inside a `waiting-*` lane;
  a write-time gate refuses to leave one standing on an item filed anywhere a scheduler would
  otherwise treat as immediately takeable, and refuses to leave a stale one (the blocker already
  cleared) standing at all. A blocker has cleared when its archive carries the shipped stamp, or
  when it was folded into another plan (the `foldedInto` key) whose archive does; a fold is judged
  by the plan it was folded into.
- **loop** — `hitl` or `afk`: does resolving the questions that remain mid-run need a human live? A
  separate axis from both the executor lane and the waiting lanes (an `afk` item can still be
  approval-parked; a `hitl` item can be fully unblocked). It is forward-only (absent means
  "unstamped", not `afk`) and it is **a note to humans, not a guard**: the drain oracle does not read
  it, so never rely on it to keep an item out of an unattended run. An item that needs a human live
  belongs in a waiting lane, or must say so in its body where the oracle's prose gate can see it.
- **epic and epicStep**: `epic: <slug>` names the epic (a big goal held in its own file) a plan
  serves, or `epic: none` says the plan stands alone; a task also carries `epicStep: <n>`, the step
  of the epic's order of work it delivers. They are the only record of which plan belongs where. A malformed
  value is a printed fact; the one refusal is the admission rule for a move into `ready/` (see
  § Epics and tasks).

## Executor lanes and model allocation

Who executes an item is decided once, at review time, and stamped — never re-derived by whichever
session happens to pick the item up. The stamp names a **lane**, not a model pin:

- **The Claude lane** — a heavy reasoning session orchestrates the item and decides at run time,
  by the dispatch rule below, whether to work inline or dispatch cheap helpers. When it dispatches
  it acts as a _thin orchestrator_: it makes the decisions and hands out the bulk work instead of
  doing it in its own context.
- **The alternate-vendor lane** — a different vendor's model writes the code while a heavy session
  orchestrates, so the bulk spend lands on a different subscription. The same thin-orchestrator
  shape applies, with that vendor's CLI dispatches standing in for cheap workers.

Current lane vocabulary is defined by [exec-model-default-lib.mjs](../../scripts/coord/exec-model-default-lib.mjs) `KNOWN_EXEC_LANES` / `canonicalExecLane`. Project model and bulk-worker allocation belong to [Model allocation & spec-pass](../runbooks/plans-workflow.md#model-allocation--spec-pass-plan-1292). Escalation remains a written per-item justification, never an unstated default. **History — 2026-10-06, plan 4551:** the former `sonnet` and `fable` lanes became one Claude lane; since plan 5390 (2026-10-27), `sonnet` and `fable` are retired values, live plans carry `claude` or `sol`, and archived plans keep their old stamps as history. An absent stamp reads as `claude`.

**The dispatch rule** replaces the old stamp-time choice between a cheap and a heavy lane. A pure
function over the item body (`claudeLaneDispatch` in `scripts/coord/claude-lane-dispatch.mjs`)
returns one of two verdicts, carried in the drain's pick JSON and printed when a session claims the
item:

- `whole-plan-worker` — the body carries `## Execution notes for the drain` (the review front-loaded
  every call) AND names no coordination-spine path. The orchestrator MAY hand the whole item to ONE
  cheap worker. A worker that hits a judgment fork parks it back; that is reported as mis-spec
  telemetry, not a reason to re-tier.
- `orchestrator-held` — anything else. The heavy session holds the judgment: it works inline or
  dispatches task by task. A small item runs inline.

Under `/local-drain` the verdict picks only the helper's model, and the session builds nothing itself:
[`local-drain-loop.md`](local-drain-loop.md) § Modification 2.

**Two cloud builders (optional, plan 9608).** A project whose routine role table carries
`cloudBuilderSplit` can run its cloud drains as two pools: a settled item (`whole-plan-worker`, a
mutation banner that says NO, not handed back) is built by a drain whose own session is on the cheap
tier, and everything else by a heavy drain. `decideCloudBuilder` in `scripts/coord/cloud-builder.mjs`
is the one rule for the queue (`--cloud-builder`), the claim and the board. With the switch off the
heavy selector still covers everything. The cheap drain makes no call the notes leave open: it hands
the item back with `cloud-builder.mjs return`. A repo without the key has one pool, as described above,
and local sessions always do.

The orchestrator records its inline-versus-dispatch choice in the run notes. Spend the scarce top tier first on the
judgment surfaces a human reads live (review passes, grilling sittings), never on unattended
execution, where a silently worse call surfaces only at review, if then.

**The default lane is data, never prose.** Which lane a front-loadable item defaults to lives in
`scripts/exec-model-default.json`, read with `node scripts/exec-model-default.mjs` and flipped with
`node scripts/exec-model-default.mjs set <lane> --reason "<the human's instruction>"`. A flip is a
config-only, review-exempt edit. No doc, skill or prompt restates the current value — they all point
at the toggle — so a flip needs no prose sweep and cannot leave a stale copy behind. The one
script-enforced default (the backfill for a no-judgment item, below) reads the same toggle, so a
flip moves both together. A flip never touches an item that is already stamped.

**The three-case allocation rule** — the review sorts every item into exactly one:

| Judgment shape                                   | Route                                                                                                                                                                                       |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Front-loadable (every hard call can be made now) | Stamp reviewed, with whatever lane the toggle names (the alternate-vendor lane only when the item is eligible for it); write the execution notes so the orchestrator may dispatch it whole. |
| Interleaved (judgment recurs through execution)  | Stamp reviewed with no execution notes (or `sol` when eligible): the orchestrator holds the judgment under the thin-orchestrator doctrine; a small item runs inline.                        |
| Mechanical (no judgment at all)                  | Self-stamp `specReview: exempt-mechanical` — no review pass needed. Every writer into `ready/` then backfills the toggle’s lane in frontmatter.                                             |

A **hard gate** overrides the table, and it is a run-time refusal: an item touching a coordination
mutex or write-spine path (`COORD_SPINE_PATHS` in `scripts/coord/claude-lane-dispatch.mjs`) is never
handed whole to a cheap worker, whatever its execution notes say. The review also refuses to elect
the alternate-vendor lane for such an item.

**The review's exit test.** A review does not only challenge the framing — it must leave the item
_drainable_. Before writing the item as dispatchable whole, answer: **could a cheap worker execute this without a
judgment call on a correctness-critical surface?**

- **No, but the calls can be made now** → make them in the item body, as an
  `## Execution notes for the drain` section pinning (a) _placement_ — where in the existing flow
  each change goes (the usual failure is correct code in the wrong spot, for example outside a
  retrying critical section); (b) the known _failure modes_ that placement avoids; (c) a
  _do-not-touch_ list scoping the blast radius; (d) a _test-harness pointer_ — which existing test
  file is the pattern.
- **No, and the calls genuinely cannot be front-loaded** (data-dependent adjudication, taste, design
  that emerges from what execution uncovers) → no execution notes; the orchestrator holds it. That
  is an earned classification, not a worry-driven default.
- **Yes** → stamp and promote; do not gold-plate.

Four further questions ride the same pass:

- **Shape, not judgment.** A dispatched worker backgrounds nothing while each foreground call is
  capped. So an item whose work is ONE long-running process — a multi-hour crawl, a detached tool
  polled across turns — cannot be handed whole to a worker even with every call pinned: the worker
  would run it as capped slices, losing in-flight work at every kill and silently starving any unit
  that needs longer than a slice. It needs the top-level orchestrator, so write no execution notes
  for it (or say so in the cost banner) so it is not read as a judgment claim. This question only
  ever moves an item OUT of whole-plan dispatch.
- **Evidence reach.** If step 1 is a premise check, name the committed path it reads and confirm
  that path is on trunk before stamping the item runnable unattended. Evidence that lives only on
  another session's unlanded branch makes the item blocked on that branch's land, not drainable.
- **The carrier.** When an item moves a decision out of deterministic code and into a judging step,
  verify — against the wire schema, the merge logic and the phase order, not by assertion — which
  step receives the undecided value and in which pass it is decided. An item that cannot answer is
  not ready to move the decision.
- **The epic's proven mechanisms.** An item that is a task of an epic assumes whatever the epic
  assumed, and those premises are never among its own cited claims, so a premise check never looks
  at them. The epic's file keeps them once, under `## Proven mechanisms`, each line naming where it
  can be verified; the review verifies each line the item leans on like any other claim, and an
  empty section on an epic with landed tasks is a finding. No code checks that an item carries a
  copy of them (the old per-item section and its guard were retired, see § Epics and tasks).
- **Files this plan changes.** A plan carries ONE explicit `## Files this plan changes` list
  (plan 4376): a bullet list, one backticked repo-relative path per bullet, naming the files the
  plan creates or edits (new files count) and never its do-not-touch or read-first files. A folder
  is allowed only with a trailing `/` and at least three path segments; no globs, absolute, `.` or
  `..` paths, no drive letters (`C:/...`); square brackets are allowed (Next.js `[city]` routes);
  one section only, running to the next `#`/`##` heading; a deeper sub-heading inside it is invalid
  (one flat list); inside the section list markers are reserved for entries, so ANY other
  list-marker line (`+`, a bullet glyph, numbered, or indented) is invalid whatever it says, and
  notes go in plain unmarked sentences, which are ignored. The review reads the list to find the
  other open plans that change the same code files (`node scripts/epics-view.mjs --files --plan <id>`, <!-- dangling-ok: the epic view command is a project script -->
  plan 8466). A shared file never holds a plan back by itself: only a written `**Blocked-by:**` line
  does. Paths in `coord.config.json`'s `land.overlapIgnorePaths` are left out of that view, on top of
  the coordination-only prefixes, and paths under `land.overlapDataRoots` show as data. An
  entry is a folder (a trailing `/`), an exact file path, or `**/<basename>` (that file name at
  any depth). Typically it holds the whole documentation folder (two plans editing the same doc is
  no reason to run them one after the other) and any other file whose parallel edits git merges on
  its own, a generator rebuilds, or a land conflict costs little to settle; the project's runbook
  names each such entry and how a land blocked on it is settled. The same list doubles as a
  dispatch's "files you may modify" allowlist. The spec
  pass writes it and the `--spec-review` stamp refuses a `spendClass: code-change` plan without a
  valid one (`exempt-mechanical` excepted); the index lint fails a `ready/` plan whose list is
  malformed or empty. One parser and validator, `scripts/coord/plan-file-list.mjs`, serves all three.
  Since 2026-12-02 (plan 7263), the parser also reads every other concrete slash-containing path on
  a bullet that names several (a child of a folder declared on that bullet is covered by the folder).
  The stamp and lint report such a bullet as malformed and ask for one backticked path per bullet,
  with code symbols and examples in plain prose.
  **Possible paths (plan 8138).** A plan may also carry an
  optional `## Files this plan may change` section for files it will touch only if an
  investigation says so. It follows every rule above and needs a nonempty definite list beside
  it; a path covered by a definite entry (the same file, or a definite folder above it) is
  dropped from it. The view of shared files marks a possible path as possible. Dispatch, the cloud
  capability check, acceptance and every file search read both sections (`paths` is their
  union). The executor promotes a possible path to the definite section through `edit-plan`
  before it edits that file, never after. If two investigations converge on one file, the second
  land may still need a merge: the plan was allowed to start, not promised a clean land.

**Shapes that up-tier regardless of how mechanical they read**, because their failure mode is a
silently wrong conclusion rather than a broken diff: (1) **world-claim items**, whose deliverable is
a claim about external reality — every named source can agree and the conclusion still be wrong, so
phrase the question as "establish who or what operates here", never as a yes/no on the named thing;
(2) **root-cause diagnosis** ("find out why X is broken"); (3) **schema or axis design**. These are
the judgment failures humans catch and gates do not, so they are where heavy-model spend pays.

**Enforcement points** — skills carry the procedure, but skills can be rationalized around, so these
make the stamps load-bearing:

1. **Mint stamp** — every fresh mint is written `stage: stub`.
2. **Promotion gate** — `move-plan <id> ready` refuses a stub whatever `specReview` it carries, except
   `exempt-mechanical`, naming the fix. Every writer into `ready/` — the interactive mover, a mint
   straight to `ready/`, and the land's auto-promotion of a newly unblocked item — runs the same check and the same two banner gates, so
   no path into `ready/` is looser than the interactive one. An unspecced unblocked item routes back
   to `pending-approval/`; a specced one failing a banner gate routes to `waiting-operator/`.
   A newly unblocked cloud-executable item over the configured spend ceiling on either forecast
   axis also routes to `waiting-operator/` for a spend decision; the interactive mover refuses the
   same promotion and prints the command to park it there.
3. **Drain filter** — the drain oracle reads the lane from the **frontmatter field**, never the
   filename. The Claude-lane pool is `--lane claude` (`sonnet` and `fable` are accepted aliases);
   the alternate-vendor lane is admitted by any drain run (an orchestrating drain session is already
   heavy-class), except in an environment with no route to that vendor's API, which refuses it
   permanently.
4. **Claim gate** — claiming refuses a stub whatever `specReview` it carries, except
   `exempt-mechanical`, closing the self-pickup bypass the promotion gate
   cannot see (an item claimed straight out of its own mint window never passes through `ready/`). The override is `--stub-ok "<authorization note>"`, recorded in the claim.

A lane stamp never renames a file or branch. `/ready-plans` is the lane view.
**History — 2026-10-27, plan 5395, operator ruling R1:** retired the 2026-07-02
file-tree lane-view decision (plan 1292 item 4); existing marked names remain unchanged.

**One commit for the whole verdict.** The stamp tool,
`node scripts/stamp-exec-model.mjs <id> <lane> --spec-review <sha|exempt-mechanical>`, with an
optional `--provenance "<model>/<effort>"`, stamps the verdict; it also takes the
cloud axis (`--cloud-exec true|false [--env <rung>] [--reason "…"]`) and the routing move
(`--move ready|<waiting-lane>`), folding all of it into ONE commit instead of three. `--provenance`
self-declares which model and effort produced the verdict; omitting it stamps `undeclared`. The
single-axis tools remain the fallback for anything the combined form does not carry. No code path
clears a stamp as a side effect — every stamp tool merges one key and never touches its siblings —
so a derailed or red item keeps its review provenance. The one way to lose it is a full-body
replace that omits the stamp keys; prefer a find-and-replace edit whenever you are not genuinely
rewriting the whole file.

**Staleness is a judgment call, not code.** A `specReview` sha pins what the review saw. If more
than about two weeks have passed since that sha's commit date when someone picks the item up, treat
it as a stub again and re-review. A raw commit-count trigger does not work in a busy shared
repository: coordination commits alone move trunk by dozens a day, so a count trips on volume that
has nothing to do with the item's own drift.

**The alternate-vendor lane's own rules.** It can share all-Sol or mixed Claude/Sol trains, with each Sol member in a fresh pinned Opus car using pickup-plan § 8.7. Train fix-attempt and self-yield caps take precedence over the solo changing-findings allowance; record fallback per member without resetting either budget. Its code is reviewed by
the normal review lane — cross-vendor diversity is not a routing requirement. And its rework rule
switches on a **repeated finding, not a round count**: keep the vendor's model while each round's
finding set shrinks or changes, and switch to the default lane only when the SAME finding (same
file, same location, same defect class) comes back unfixed after two consecutive rounds — a model
switch helps against a model's blind spot, not against a genuinely hard fix. Record the switch in
the item body and hand the switched-to worker the earlier rounds' findings so it does not start
cold.

Rationale for the whole scheme: heavy-model spend at review time is one-time and buys parallel
unattended execution; heavy-model spend at execution time is several times larger per item and
serializes on one session. The lane choice is not the safety net — the gate ladder (mandatory
review, pre-push gates, land gates) is.

## The two mandatory banners

Every item carries two short, single-line banners near the top of the body, because these are the
two facts an unattended scheduler must extract without reading a word of prose:

1. **A mutation banner** — does this item write to the shared, authoritative dataset that many
   workers read and write concurrently? This is the single bit that decides how aggressively the
   landing mechanism has to serialize this item's merge against others (see `landing-queue.md`) — a
   "yes" item can silently clobber another in-flight item's writes to the same data if two such
   items are ever allowed to merge unserialized.
2. **A cost-forecast banner** — the expected spend to execute this item, kept on two separate axes:
   real money leaving an account (paid APIs, external services) versus computation billed against a
   subscription. Only the real-money axis gates anything; the computation axis is informational. An
   unattended drain reads this banner and makes exactly one of three moves: proceed silently (zero
   real-money cost, or a code-change item under a standing per-item ceiling), pause for an explicit
   human go-ahead (a bulk data-pass with any nonzero real-money cost always asks, regardless of the
   figure — spending real money on a mechanical re-run is a decision a machine does not get to make
   for a human), or — if the banner is missing, unparseable, or half-written — pause on the very
   first such item and stall the entire unattended run.

Both banners are enforced by a lint that blocks any push touching the ready lane if a tracked item
there carries a missing or malformed banner. The point is narrow and mechanical: "the lint is clean"
should be equivalent to "the scheduler will never stall on this item for an unreadable forecast."
The lint is scoped to `ready/` (the queue the drain consumes) and to tracked files only, so an
untracked or foreign item never gates an unrelated push; an item promoted from a waiting lane is
checked when it enters `ready/`. The same check also runs at promotion time in every writer into
`ready/`, through ONE shared predicate, so a mover and the lint can never disagree about what
"parseable" means.

A few mechanical details decide whether the banners actually parse:

- **One line, fixed grammar.** The cost banner names both axes on one line —
  `> 💰 **Cost forecast:** Cash $0 · Claude ~$12 — <what the spend is for>` — because the parser
  reads to end of line. Put the whole model-spend forecast right after `Claude` and close it with a
  full stop, a colon or a bracket: the reader takes its high end. When the words after the amount do
  not close it, the largest figure in that part counts, and the real-money part is always read that
  way. A missing, prose-only, "to be decided" or half-written banner (one axis label present, or a
  label with no figure) parses as _unknown_. A legacy single-figure banner stays valid and is read as
  the real-money axis.
- **A missing mutation banner reads as "yes".** The drain oracle treats an absent or unreadable
  mutation banner as the conservative answer for both sorting and serialization.
- **The ceiling, and when a real-money question is worth asking.** The standing per-item ceiling is
  project config (`operatorSpendCeilingUsd` in `coord.config.json`). Inside an approved item, a
  session spends real money up to that ceiling without asking — under it, a figure is a fact in the
  banner, not a question for a human. The ceiling never allows a paid AI key: a key has the
  project's small jobs (a stated kind of work up to a stated cost) and for everything else its own yes (§ Grill at spec time, step 1). A **data-pass item** (a bulk re-run of an existing process over
  many records, with no code change behind it) always asks before it spends, whatever its forecast;
  a **code-change item** gets the full ceiling, including the re-run it needs to prove its own fix.
  The durable form of that line is a `spendClass: code-change | data-pass` frontmatter key stamped at
  review time; when present it always wins, and a path-based heuristic over the item's task list is
  only the fallback for an item that never stamped it.
- **Park and continue, never halt.** When the drain meets an item its cost gate will not run, it
  moves that item to `waiting-operator/` with a blocked-by line naming the cost pause and keeps
  draining; the item is named in the run's closing skip list. A cost gate that ENDS the run on the
  first expensive item turns one unreadable banner into a whole idle window.
- **Cost is never a blocker on its own.** Because the drain pauses before spending, a cost-gated
  item is safe in `ready/`. There is deliberately no "cost" value for a waiting-lane unblock marker —
  a move to `waiting-operator/` citing cost alone auto-routes to `ready/` — and a blocked-by line
  names items and decisions only, never a spend clause.

## The evidence floor

A review process is extremely good at surfacing latent "could go wrong" concerns, and if every one
of them becomes its own tracked item, the backlog fills with items nobody can prioritize against
each other: measured on one busy backlog, over half of all new items were minted from review
findings or code reading with no observed wrong output at all, and each one cost a full item cycle
(mint, review, pickup with cold context, its own review, its own land) plus a human's attention.
The review machine, not observed failure, had become the item factory. The evidence floor keys the
vehicle on **how the problem was found**, not on how bad it sounds:

- **Evidence decides the vehicle.** A surfaced issue may be minted as its OWN item only when its
  wrongness was OBSERVED: in the output of a real run of the workload, on a live surface, in a
  measured run over a real corpus, or reported or commissioned by a human. A LATENT finding (review,
  audit, or code reading says it could go wrong; nothing observed wrong) first takes the fix-now
  test (`review.md` § Disposition policy), and on failure becomes ONE LINE in the running debt
  ledger — never its own item. Urgent live wrongness still jumps every queue.
- **The ruler never gets items.** Measurement tooling — census scripts, row validators, report
  plumbing — does not ship to users. A defect in it is fixed inline by the session that needs the
  measurement, or takes a debt line. Items minted by reviews of OTHER ruler fixes are the chain this
  rule kills. A ruler defect that invalidates an already-reported verdict is a human escalation, not
  an item.
- **Promotion is by observation only.** A ledger line becomes an item when a real run implicates
  it, a live surface shows it, or a human asks. Nothing is deleted; a genuine latent bug waits at
  most about one run cycle before it is observed.
- **The class is a stampable value**, because prose does not bind. The key is `evidence:`, one of
  `observed-wave`, `observed-live`, `observed-measured`, `operator` or `latent` (a "wave" being one
  batch run of the real workload). Stamp it with `node scripts/stamp-evidence.mjs <id> <value>`, or at mint time with
  `next-plan-id.mjs claim --evidence <value>`. `move-plan <id> ready` **refuses** an item stamped
  `latent` in any category the project lists under `planCategories.evidenceGated` in
  `coord.config.json`, naming both exits: fold it to a debt-ledger line, or upgrade the class once a
  fresh observation supports it. Coordination and infrastructure categories are normally left
  ungated, because their own, stricter severity floor already governs them. A MISSING key never
  refuses — the stamp is forward-only, with no backfill.
- **Deferrals carry the pointer too.** Dispositioning a review finding to a new item takes
  `record-review.mjs disposition <key> --plan <id> --observed "<pointer to the observation>"`, and
  warns (never blocks) without one. The observation is stored as its own structured field, never
  folded into the item id, which other gates match as a filename prefix.

## The two-ledger idea: fog vs. out-of-scope

Not every idea worth tracking is a work item yet. Two very different kinds of "not now" show up on a
live backlog, and conflating them into one list is a mistake in either direction:

- **Fog** — an in-scope question that is too dim to phrase as a precise work item yet. The right
  test is not "is this important" but "can I state the question precisely enough, right now, for
  someone else to act on it later" — if yes, it is a work item (however blocked); if no, it is fog.
  A fog entry is periodically re-tested against a trip condition, and the moment it can be phrased
  precisely, it **graduates into** one or more real items.
- **Out-of-scope** — an idea that was deliberately killed as beyond the current goal. Out-of-scope
  entries **never graduate back** on their own; they return only if the goal itself is redrawn, as a
  fresh entry, never by resurrecting the old one.

These need **opposite** write disciplines on the same conceptual list: fog entries are living and
expected to move; out-of-scope entries are permanent tombstones. A single ledger with one graduation
rule gets one of the two wrong — either a killed idea can silently drift back onto the active
backlog because nothing distinguishes "still open" from "closed for good," or a genuinely open
question sits unexamined because it reads, at a glance, like something already settled. Splitting
them into two labeled sections of one small document — never the backlog of real items itself —
keeps both disciplines legible: one section is swept for graduation candidates on every review pass,
the other is appended to and never re-read as a to-do list.

## The review rituals: spec-pass and board-pass

Two rituals are what actually moves an item out of the resting lane, and they operate at different
scope:

- **A single-item review pass** is a heavy-reasoning-model challenge applied to one item: verify
  every factual claim the item makes against the _current_ state of the repository (not the state
  when it was written — things ship out from under a resting item constantly), confirm the work is
  not already done, check for overlapping or dependent items in flight, check internal consistency
  (no contradictions, acceptance criteria that are actually falsifiable), and sanity-check both
  mandatory banners against what the item's own steps would actually do. The output is a
  **verdict**, not polished prose — most resting items were minted mid-execution of something else,
  so the default assumption going in is that the framing, not the detail, is what is wrong. A
  passing verdict stamps the item reviewed and routes it out of the resting lane in the same pass —
  to ready, or to the matching waiting lane if it turns out to be genuinely blocked.
- **A board-wide review pass** runs on a cadence over the _entire_ backlog rather than one item, and
  is deliberately two-phase: a sweep phase reads everything and produces a ranked, durable proposal
  (which stubs are ready to graduate, which items should fold together, which should close); an
  execute phase runs only on a human's per-item go-ahead, reusing the sweep's own analysis rather
  than re-deriving it. The human turn between the two phases is the only gate — there is no
  additional approval layered on top of it.

Both rituals write through the same stamping authority, so a board-wide pass re-verdicting one item
mid-sweep and a standalone single-item pass never disagree about what a "reviewed" stamp means.

## Grill at spec time

The review's exit test (§ Executor lanes and model allocation) asks whether a worker can execute
without a _technical_ judgment call. Its twin asks whether a session can execute **without asking a
human mid-run** — and for a technical-design or plan-scope fork (split or fold, which lane, which
model, whether to file a follow-up) the answer is always yes. The session picks its recommended
option, writes it into the item body as a `## Session decisions` entry — the option chosen plus a
one-line why, in the session's own decision voice — and proceeds. `## Session decisions` is inert by
construction: no tool requires it, none blocks on its absence, and it never counts as an open
question.

**What reaches the human, in this order.** Stop at the first step that fits. The lane-door judge
reads the same order (`scripts/coord/operator-lane-judge-prompt.md`), and every skill that asks or
parks points here.

1. **An act that keeps the human's own yes** is asked, however cheap, clear or easy to undo it is
   and whatever is recommended: putting something live outside the releases already approved, mail to
   an outside address, a new step that can stop a push, a land or a deploy, landing with something
   still unproved, an act that destroys something or is hard to undo, a hand edit of curated data, a
   sign-off of right answers in a signed key, a paid AI key (one billed per use; the same work
   on a subscription is not this act) for anything but one of the project's small jobs, a pause the human set, and the human's own go to start
   building an item whose goal they have not confirmed. A confirmed goal is that go: the item then
   waits only for another act in this step, or for step 2. A project can also give standing approval
   for a routine repair (an observed fault, a right result that an existing source settles, a repair
   that can be undone, a whole cost under the spend line). Where its rules do, such a repair has the
   go without an individual confirmation. Where they do not, the confirmation is still needed.
   In the same way a project's rules can name one kind of data correction as the session's, for
   example a value that an agreed source plainly shows. The hand edit and the signed key then give way
   for that kind only, and every other act in the same question keeps its own yes. A question that
   leaves out what the source shows goes back to the session to look it up, which is no permission to
   enter the value.
2. **A cost over the spend line, a legal risk, a login, an ID check or a payment, or a choice that
   clearly changes what the product is and has no clear best answer** is asked. Before an account or
   a key is asked for, say which others were tried.
3. **Everything else is the session's,** whatever axis it would fit: wording in any language, the
   instructions a model reads, layout, a display default, a technical or scope choice, a pick between
   written options with a clear best one. It goes under `## Session decisions`, and the human is told
   afterwards in one line.

An older rule that sends wording or a smaller choice to the human is overruled by this order. Unsure
whether step 1 or 2 applies: ask. Unsure about wording or a technical choice: decide. A project adds
its own sentences (its spend line, its approved releases, its standing holds) in `coord.config.json`
`operatorLaneJudge.rules`; the judge reads them after the general order.

The question carries the facts that decide it. The judge sees the title, the summary, the lane and the
question (for a grill item with its indented context), never `## Session decisions`.

Only a question that passes step 1 or 2 may park, and it names one of a fixed set of **human-only
axes**:

| Axis          | What it covers                                                                                                       |
| ------------- | -------------------------------------------------------------------------------------------------------------------- |
| `product`     | A choice that clearly changes what the product is and has no clear best answer                                       |
| `policy`      | A legal or privacy posture, a new stop, or a rule that changes what the product is                                   |
| `money`       | Real money above the standing spend ceiling                                                                          |
| `access`      | A paid AI key for anything but one of the project's small jobs, or a login, an ID check, a payment, an act in person |
| `data-ruling` | A hand edit of authoritative data that policy reserves for a human, or a sign-off on a dataset                       |
| `hold`        | A pause the human set, or a goal neither confirmed nor under standing approval (operator lane)                       |
| `manual`      | An out-of-band action (operator lane only)                                                                           |

A project may keep its own standing rules for this step, for example how a rule already settled for one market applies to another. The source project keeps them in `docs/runbooks/plans-spec-pass.md` § Grill at spec time, and a session reads them there before it parks a `policy` question. <!-- dangling-ok: the source project's spec-pass runbook, not shipped in the kit -->

A question that fits no axis is, by definition, a session decision — never a park. Two shapes are
never a question at all: "land now, or wait for a better moment?" on an already reviewed and gated
item (landing is one self-invoked call — run it), and "may I write this debt-ledger line?" (filing
a sub-floor line is pre-authorized, like a stamp).

**Never ask inline during a sweep** — an unattended ten-item review pass must not block on question
one. Write the question into a `## Grill questions` section in the item body, in exactly one shape:
**a numbered list and nothing else**. Every item opens with `N. ` at column 0 followed immediately by
its own `` `[axis: <tag>]` `` marker, and any context or recommended answer goes INDENTED underneath;
a bullet, a bold line, a sub-heading or bare unindented prose anywhere in the section is refused
outright, never read as a question of its own. Then park the item with
`node scripts/move-plan.mjs <id> waiting-grill --blocked-by "<the question in one line>"`, which refuses:

- a body with no non-empty `## Grill questions` section, or one that is not the numbered-list-only
  shape (naming the offending line);
- an item missing a recognised axis marker OPENING its own text — fail-closed, naming the axis list
  and pointing at `## Session decisions` as the alternative;
- a re-park whose questions section is byte-identical (whitespace aside) to the previous park,
  naming that park's commit;
- an item already carrying the literal token `[RESOLVED]`, `[RULED]` or `[ANSWERED]` immediately
  after its axis tag. The token is a DECLARATION the writer emits in that fixed position, not
  something inferred from prose, so "see ruling R1 below" inside an item never trips it — and never
  satisfies it either.

The return path is a **batched grilling sitting** (the `/grill-lane` skill): it opens by re-routing
any question whose axis looks wrong (to `## Session decisions`, or to the correct axis) before a
human is asked something they did not need to answer, interviews the rest, records the answers as
`## Operator rulings`, folds durable defaults into the owning docs, and routes each item out. A
recorded answer MOVES its question to the rulings section (preferred), or stays behind for the
record marked with the literal token. Entry to `ready/` from any lane is refused if the body has
nonempty `## Grill questions` and no `## Operator rulings` (2026-07-18, plan 2034).

**Which lane: route by what the human's reply looks like.** A go/no-go or timing call on an
already-specified action goes to `waiting-operator/`, with an `unblock: decision` marker and a
blocked-by line carrying one axis tag (`unblock: manual` — the human must personally act — admits
only the `manual` and `access` axes; `access` means a step by the human in person, never work that
only needs a session on the human's machine, which goes to `ready/` through `move-plan <id> ready
--local-leg`). A reply that is _content_ which must be written into the body
before execution can be fully specified, and that fits an axis, goes to `waiting-grill/`. An item
needing both parks in the grill lane first; the approval hold follows once the rulings exist.

Why front-load it: a heavy model's spend at review time is paid once and buys unattended execution;
the same question discovered mid-run stalls a session, or worse, gets role-played on the human's
behalf.

## Park visibility

Unattended executors meet forks they cannot resolve, and the shape of their exit decides whether
anyone ever notices. A three-tier ladder governs them:

1. **Fix in-session, autonomously** — a confirmed correctness finding on the item's own target
   surface, up to the review round cap (`review.md` § Stopping rule); a clean scoped re-review ends
   the loop.
2. **Defer, disposition, keep landing** — an out-of-scope or other-subsystem finding, but only after
   it fails the fix-now test, routed per the severity floor (`review.md` § Disposition policy).
   Filing an item or a debt line is pre-authorized and does not stop the run.
3. **Park to a human — never decide, never file around it** — product judgment, real-money spend,
   policy inversions, anything that needs a human live.

**A tier-3 park must be VISIBLE within the same run.** The failure it prevents: an executor that
parks by writing a hand-off note and stopping, leaving the item claim-held in `in-progress/`, is read
by every later sweep as a stalled session rather than a decided park — the human's eventual answer
arrives a day late and turns out to be the hand-off's own recommendation. So:

- **Filter first.** A technical-design or plan-scope fork is answered on the spot and written to
  `## Session decisions` (§ Grill at spec time), never parked. Only a genuinely human-only question
  still parks.
- **A local-machine remainder is not a park.** When the cloud part is done and what is left needs
  only a session on the human's machine (no step by the human in person), hand the item back with
  `node scripts/move-plan.mjs <id> ready --local-leg "<what is left for the local session>"`: one commit moves it to `ready/`
  with `cloudExec: false` and a `cloudExecRestore` marker, and the weekly re-file
  (`resetCloudLandState`) restores `cloudExec: true` for the next cycle (plan 6244). The same goes for
  a step that is already approved, or needs no yes, which Claude Code's permission check refused in an
  unattended run: no other form is tried, and the item goes back this way, never to the human (plan 8838).
- **Self-move out of `in-progress/`.** Write the decision into a `## Grill questions` section first
  (numbered list, each item opening with its axis marker, context indented), naming the exact
  decision and the recommended answer, then run `node scripts/move-plan.mjs <id> waiting-grill --blocked-by "<the question in one line>"`
  (the reason is required; the move's lane door (§ The lane door) also refuses a plain wait on another plan and an
  unchanged re-park). If
  the body genuinely cannot carry a questions section, fall back to
  `move-plan <id> waiting-operator --blocked-by "[axis: <tag>] <the decision>" --unblock decision`
  — never leave the item un-moved.
- **Keep the hand-off section** naming the branch pushed to the remote: that branch is the durable
  pointer for whoever adopts the work.
- **Release the claim** (`node scripts/release-claim.mjs release <id> --expect-holder <sha>`, your
  own claim's `sha` from `claim-plan.mjs status <id>`; since plan 5741 the move has already paused
  it, and exit 3 or 4 means it is no longer yours, so stop and report). A held claim does not help
  adoption — adoption refuses a claim held by another session at any age — it only forces every
  later body edit through an override and reads as "claimed" to every drain until someone
  force-releases it.

Return paths: the grilling sitting sweeps `waiting-grill/`; the `/unblock-lane` skill walks
`waiting-operator/` (triaging decision-blocked items, which it interviews, from action-blocked ones,
which it reports, and spec-blocked stubs, which it hands to a review pass). A board-wide review pass
reports the grill lane's size and oldest age and nudges a sitting once it holds three or more items
or its oldest is a week old.

## The lane door

A park is only useful when it carries a question a human must answer. A move into
`waiting-operator/` or `waiting-grill/` (by `move-plan.mjs`, or the combined
`stamp-exec-model … --move` form) therefore passes three checks the parking session cannot write
its way past, and, where the project asks for it, one that makes the park readable:

- **The item says why it is there.** With `requireWhySection: true` in `coord.config.json` (off in
  the core), a move into either lane needs the section `## Why this waits for you` right under the
  title, with three filled lines: `**Why it is yours:**`, `**What you do:**` and
  `**What happens then:**`. `--why-yours`, `--why-you-do` and `--why-then` (all three or none) write
  it in the same move. A refusal names the missing lines. The check reads that the lines are there,
  not whether they are right. A move out of both lanes removes the section. Tools that park an item
  write their own three lines.

- **A plain wait on another item is refused.** A Blocked-by line or grill item that only names
  another item and says it must land first (no choice, no question) is a dependency, not a
  question. The refusal prints the `move-plan <id> waiting-blocked --blocked-by "…"` command, the
  lane the land step clears by item id. An operator-imposed `[axis: hold]` is never this case.
- **An unchanged re-park is refused.** A question that matches the item's previous park in either
  lane (whitespace, list numbering and the status line aside) names that park's commit: nothing
  changed, so parking again cannot help. Change the question, or record the answer and route the
  item elsewhere.
- **The lane-door judge reads every question.** `move-plan` sends each parked question, with the
  item's title and summary, to a fresh no-tool model call (`scripts/coord/operator-lane-judge.mjs`;
  its instructions are the reviewable `scripts/coord/operator-lane-judge-prompt.md`) that did not
  write it, and gets back `operator` or `session` per question with a one-line reason. The verdict
  is stamped in the item body as a `## Operator-lane judge` section in the same commit as the move,
  with a fingerprint of the questions and one of the full instructions. A stamp made under other
  instructions counts as not judged, so the backstop judges that item again; a stamp with an
  `--operator-park` override keeps counting. The judge also says which of the two lanes fits, and the
  move prints a note when the item went to the other one; it never refuses for that.
  The call runs on the caller's own `CLAUDE_CONFIG_DIR`, or, when none is set, on
  `operatorLaneJudge.loginFolder` if that folder exists (the core default names none). A login that
  cannot be used is stamped `unjudged` with `setup fault` and the folder's name.

`coord.config.json` `operatorLaneJudge.mode` decides what the judge does:

- `off` (the core default): the judge is not called and nothing is stamped; the first two checks
  still apply.
- `stamp`: the verdict is recorded and the park goes through whatever it says.
- `refuse`: a `session` verdict refuses the park, printing the judge's reason and the option it
  would pick, so the session decides the question itself under `## Session decisions`.

`--operator-park "<reason>"` lets a park through a `session` verdict (the human said to park it, or
the session has a concrete reason the judge could not see) and writes the reason into the stamp. A
judge that cannot run (no binary, a timeout, an unreadable reply) never stops a move: the stamp
reads `unjudged`. An approval-gate park (the card park the gate tool makes, told apart by the gate
tool's own Blocked-by line for a gate the item's body names) skips the judge, the plain-wait refusal
and the cross-lane re-park check; any other park of an item that declares `approvalGates` passes all
three. A `waiting-grill/` park states its reason like every other waiting lane: `--blocked-by` is
required there too.

## Batch lanes

A **batch** rides 2–5 small, homogeneous, reviewed items through one worktree, one review and one
land, instead of N of each. It exists to kill the fixed per-land tax — the pre-push gates, the
review fan-out, the claim, board and index bookkeeping — that dominates a small item's total cost.
Small coordination-tooling items are exactly the shape it targets.

**A batched review is not heavier in aggregate.** Measured on real review markers, a batch review's
finder fan-out is the same size as ONE solo review's; only the verifier stage scales with the diff.
So one four-member batch review runs roughly half the total review agents of the four solo reviews
it replaces, and it runs before enqueue, off the queue's serialized path — it trades cheap parallel
tokens for scarce serialized land slots. The argument does hold for heavy-judgment items: a union of
design-heavy diffs dilutes finder attention and couples fix passes, so batches of orchestrator-held
items stay small and judgment-dense items prefer solo lands.

**Batching is an execution arrangement, never a body merge.** The items stay separate files in
their own lane folders; only where they execute and when they land are shared. Overlapping or
duplicate items go through a consolidation (which folds bodies into ONE item) — a different
operation.

**Eligibility is script-enforced** by `node scripts/claim-plan.mjs batch <id1> <id2> [...]`: 2–5
ids for ordinary trains (the claim primitive accepts 2–8), every member reviewed, all members
in known batchable canonical lanes (`claude` or `sol`, mixed allowed), and homogeneous mutation
banners (all "yes" or all "no"). Resolve the member lane first: Sol always rides a fresh pinned
Opus car using `pickup-plan` § 8.7; Claude follows its dispatch verdict (Sonnet for whole-plan-worker,
Opus otherwise). A cloud drain with two builders claims a train only when every member is its own
(§ Executor lanes and model allocation), and members that came back on one shared branch are claimed
only together. `--force` bypasses mutation-banner homogeneity only — never known/batchable validation, count,
id resolution, or the reviewed check; a stub member needs `--stub-ok "<authorization note>"` instead,
recorded in the claim.

**Lifecycle:**

1. `claim-plan.mjs batch <ids…> --slug batch-<date>-<theme>` — an all-or-release claim of every
   member in one atomic push, projected as ONE commit: every member moves to `in-progress/`, gets a
   board row tagged with the batch slug, and shares one session entry. Each member's claim records
   the batch slug, and that is the membership record (plan 5741 retired the write-once manifest
   file).
2. `cut-worktree.mjs <batch-slug>` — one worktree and one branch for the whole train.
3. A conductor (the `batch-train` skill) runs a fresh worker per member, sequentially, each
   member's commits prefixed `<id>:`.
4. ONE review over the branch's whole diff.
5. `done-worktree.mjs <batch-slug>` — batch-aware by the live member claims that name the batch:
   one queue slot, one review marker, then one close-out commit that archives every member still
   in `in-progress/` (promoting their unblocked dependents), skips any member that was re-parked,
   releases every member's claim and removes every member's board row.

**Derailment.** A member that goes wrong mid-train has its commits dropped, is moved to a waiting
lane, has its claim released and its board row removed (`claim-plan.mjs derail <id>`). Releasing
its claim is what takes it out of the batch. Live status is read off each member's folder, so a
member re-parked without a derail reads "re-parked, skipped" at close-out, not "archived".

**Where batch state lives.** No batch database: one claim per member (the live claim, carrying
the batch slug and the member's session state) and each item's folder (live status) are the whole
model. **Crash-resume** follows from it: a bare re-invoke of the land is idempotent. Live member
claims mean "batch still live"; after the merge, when the land has already released them, a
re-invoke reads the members off the released claims and finishes the close-out while any member is
un-archived. A batch-prefixed landing-queue entry is pruned once no live claim names the batch.

**The proposed-batch roster.** A board-wide review pass writes each proposed batch as a folder under
`docs/superpowers/batches/<slug>/` (a README with slug, lane, members and theme, plus a
`dependencies.md`), and the session that claims a batch deletes its roster entry in the same
session. `node scripts/batches-view.mjs` is a read-only view of the roster — one row per batch
with members, the per-member lane, dependencies, and two flags computed off a LIVE re-scan of the
lane folders rather than the roster's snapshot: an unknown or non-batchable lane (shows `✖ refused`, the claim
gate's lane rule), and **drift** (a member no longer in
`ready/` since the row was written — the strongest sign a row is stale). Dependencies use a small
machine-parseable block the parser defines and the writer conforms to:

````text
## Epics and tasks

An **epic** is one big goal, held in its own file, one per slug, in the folder `docs/superpowers/plans/1.epics/`. It is never built and never lands. A **task** is a plan that names an epic; a **stand-alone plan** says `epic: none`; a **step** is one line of the epic's order of work; the **orchestrator** is the one session that runs an epic at a given time; a **shared surface** is a file many plans pass through, listed in config.

- **The file** carries a goal, the statements that prove it done, an order of work (a fenced `steps` block, one line per step, `<n> | <step name> | <needs>`, the last step the proof step), what is left out, the mechanisms its tasks assume, open questions, a next line and a dated log. Only its orchestrator writes it, and it is published by explicit path through the master publisher, because the plan store holds plans and the board only.
- **Membership lives on the plan**, in the two keys above, set from the command line with `edit-plan.mjs <id> --set epic=<slug> --set epicStep=<n>` (repeatable, with `--also <id…>` for more plans in one commit). The epic file lists no plan ids, so the two can never disagree. Task state is counted from the plan's folder, never typed by hand.
- **Views** are read-only: the epic overview and the per-epic view, and a shared-surface view that lists every open plan naming a file under a surface, or any other file two open plans both name.
- **The orchestrator** takes the epic through a claim keyed by the epic's slug (a second session told to run the epic takes it over; the file is the memory), approves the epic's tasks, hands them to the cloud drains where the cloud rubric allows, sends helpers to build what cannot run in the cloud and never builds a plan inline itself (operator's pick 2026-11-28), and writes the file back before any wait that outlasts a turn. It releases the claim at the end of the sitting. Its sitting is the skill master `coord/skills/epic/SKILL.md`; the views are the skill `coord/skills/epics/SKILL.md`. <!-- dangling-ok: the two epic skills are not in the kit manifest yet (plan 6858 decision S8) -->
- **The admission rule.** A plan leaving the holding or parked lane for the ready lane, or minted
  straight into it, must name an epic or say none (`epic: <slug>` or `epic: none`). It is one gate in
  the one lane-entry list, behind the config switch `requireEpicKey` (default off in the shared
  defaults, so a repo that does not run epics is unaffected). It reads the plan only, never an epic
  file. It is judged only on a move into the ready lane from the holding lane, from the parked lane or
  as a ready mint, and never on a move from the in-progress lane or any waiting lane, so no
  unattended mover can strand a keyless item; the land's promotion of waiting items never asks it.
- **Spec passes** route an item of an epic like any other item, keep its legal existing keys and never
  write the epic file. See `coord/skills/spec-pass/SKILL.md` § Tasks of an epic.
- **Retired:** the `program` grouping tag and the per-item inherited-premises section with its
  guard. An epic's file replaces both; the tag was taken off every item outside the archive, an
  archived item keeps it as history, and a hand-typed one is inert. `edit-plan.mjs --unset <key>`
  removes a frontmatter key (repeatable, combinable with `--set` and `--also`, same guards).
- **Version skew.** A work copy cut before the retirement runs its older scripts: it still demands
  the premises section of an item carrying the old tag and does not ask for `epic:`. Taking the tag
  off every item only removes violations of the old guard, so after that it has nothing to key on in
  any copy.
- **A drain is not changed:** it still picks one plan at a time from `ready/`. A step order reaches a drain only as a wait between plans, written at approval.

Command names, the file format and the claim's exit codes: the project's own `docs/runbooks/plans-workflow.md` § Epics and tasks (plan 6858). <!-- dangling-ok: the project-side workflow runbook, not shipped in the kit -->

## Dependencies

```dependencies
<left> <relation> <right> [: <free-text reason>]
```
````

where each side is a batch slug or an item id and the relation is `blocked-by`, `overlaps`, or
`order-after`; an absent section degrades to an empty column, never a crash. **A batch's gate holds
only OBJECTIVE conditions** ("item X lands", "date Y"): a human's approval of a proposed batch clears
the gate in the same pass, and "waiting on a go-ahead" is never parked in the gate field, where
nothing surfaces it.

## What this costs

The lane-as-state design has a real cost: every mutation is a full file move plus a header rewrite,
never a cheap in-place flag flip, and every reader that wants to know "is anything blocked on item
N" has to walk the tree rather than run one indexed query. At a few thousand items this is
negligible; it would not scale to a backlog with millions of entries without an index layer sitting
_beside_ — never replacing — the lanes themselves.

See also: `claims.md` (the lock that gates entry into in-progress), `landing-queue.md` (what
serializes an in-progress item's merge back to trunk), `land-spine.md`, `review.md`,
`rule-tiers.md`, `bake-offs.md`.
