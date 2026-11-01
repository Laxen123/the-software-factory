# Land spine

When several agents work in parallel, each producing its own branch, every one of those branches
eventually has to reach one shared trunk. If "is this safe to merge" is answered by whichever agent
happens to be doing the merging — its judgment, its checklist, its mood — then every session invents
its own bar for safe, the trunk accumulates states nobody actually verified, and two agents merging
in the same window can each undo the other's work without either one noticing. The land spine is the
fix: one deterministic, self-invoked program is the _only_ way a branch reaches the trunk. It never
asks anyone to judge whether a merge is safe; it runs a fixed sequence of checks and either
completes the merge or stops at a named, machine- readable reason. What it prevents is not "bugs" in
the ordinary sense — it prevents a landing procedure that varies by who runs it, races between two
agents merging into a target that moved under them, and a trunk that silently regresses because the
human or agent doing the merge had a plausible-sounding reason to skip a step just this once.

## The phase map

A land is one process with a small number of ordered phases. Each phase is a plain function that
takes a context object and returns it, possibly extended, to the next phase — the boundary between
phases is a function call, not a convention someone has to remember to respect. **A land is a merge:
no phase runs a test suite, and no phase rebases the branch.** The branch's tests ran once, at the
author's push ([`hooks.md`](hooks.md)); the periodic full run outside the landing path owns
everything a push cannot see.

| Phase               | Purpose                                                                                                                                                                                                                        | Typical stop                                                             |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| **Preflight**       | Resolve which work item is being landed; confirm the tree is clean, the branch is pushed and the remote branch tip equals the local one, no orphan merge is left, and the trunk carries no wedge left by a prior failed land.  | A dirty tree, an unpushed tip, a wedged trunk (`PREFLIGHT_FAIL`).        |
| **Readiness seams** | Confirm the review verdict applies to the pushed tip, every review finding is dispositioned, the data-provenance seams pass, and the knowledge-base decision is recorded. An optional live check is read as advisory evidence. | A missing review or open finding; a provenance or knowledge-base seam.   |
| **Merge test**      | Merge the pushed tip onto the trunk tip in memory (a merge-tree computation, no checkout, well under a second).                                                                                                                | A conflict: halts `LAND_BLOCKED` with the files named, before the queue. |
| **Queue admission** | Enter a FIFO queue for the merge slot itself. Only the merge step is serialized.                                                                                                                                               | The queue is occupied; this is a wait, not a failure.                    |
| **Trunk merge**     | At the head: check the reviewed tip, recover the merge tree if necessary, layer master-owned close-out effects onto it, format and push one merge commit. Release the slot after confirmation; finish external plan close-out. | A conflict at the head halts `LAND_BLOCKED`, slot released.              |
| **After merge**     | Outside the slot: verify external plan/board close-out when the plans ref is authoritative, then release the claim, author carry-forwards, run advisory extras and tear down.                                                  | Remaining cleanup can be resumed with `--finish-close-out`.              |
| **Teardown**        | Remove the branch's working tree, kill any background process it started.                                                                                                                                                      | Essentially never — teardown is designed not to be a judgment point.     |

**What the head slot is for.** A land at the head of the queue only merges. Everything that can
churn — fixing a conflict, re-pushing — happens before the land takes a slot, and everything after
the merge push — claim/queue release, carry-forward authoring, deploy check and teardown — happens after it gives the slot back. A
conflict, whether the merge test finds it before the queue or the trunk moved during the wait, is
resolved by the author with a merge commit from the trunk into the branch, one push, and a fresh
land that re-enters at the tail. Nothing holds the head while a conflict is resolved.

## Seams: a named-exit discipline

Every point where the spine can stop short of a completed merge is a **seam**: a stable name
(`REVIEW_NEEDED`, `QUEUE_WAIT`, `LAND_BLOCKED`, and so on) paired with a distinct process exit code.
This is the single most load-bearing property of the whole design. Without it, a caller — especially
an unattended agent with nobody to ask — has to infer what happened from free-text output or a bare
nonzero exit code, and "the merge didn't happen" collapses every possible reason into one
undifferentiated failure. With named seams, a caller reads the seam name, resolves the one concrete
thing it names (do the review, wait out the queue, resolve the conflict), and re-invokes the exact
same command.

No seam is a test result. A step that can stop a land on a test result or on a wall clock is not
added on any session's own judgment; it needs the owner's explicit yes for that step, and the spine's
own test asserts that the land invokes no test runner and no rebase.

## Why the land runs no tests

Earlier versions of this design ran the expensive checks inside the land — a full test suite, a
production build, domain correctness gates — and then had to make that affordable: resumable
chunked gates, a per-attempt proof cache, a content-addressed pass cache, a re-sync and re-prove
round whenever the trunk moved. Each of those made the same gates cheaper; none made them go away,
and a land that should take minutes took hours. The current design deletes the category instead:

- **A test runs once, where its author can act on it.** The branch push runs the tests paired with
  the files that push changed, once, under one wall clock, and never fails on a red; the author
  fixes a critical red on the spot and files anything else as a work item.
- **The trunk moving is not a reason to run anything again.** Two branches green alone and red
  together are possible; the periodic full run finds them, and the measured rate of such clashes was
  low enough that the owner accepted that risk.
- **The land stops only on what is not a test:** an unrecorded review, an open finding, a
  provenance or knowledge-base seam, the shared-dataset mutex, a merge conflict.

## Extension points and the registry contract

The spine's own code should never contain a fact about any particular project. Everything
project-specific is supplied as **data**, through four registries the core spine consults at the
matching phase boundary:

| Registry           | Runs                                              | Shape                                                         |
| ------------------ | ------------------------------------------------- | ------------------------------------------------------------- |
| `contextExtras[]`  | Once the changed-file set is resolved             | `{ name, run(ctx) → object }`, merged into the shared context |
| `landSeams[]`      | Inside the readiness phase, in a documented order | `{ name, check(ctx) → { ok, seam, message } }`                |
| `postMerge[]`      | After the merge is confirmed on the trunk         | `{ name, run(ctx) }`                                          |
| `closeOutExtras[]` | After bookkeeping is complete                     | `{ name, run(ctx) }`                                          |

`contextExtras[]` exists because not every project-specific need is a seam. A project often has to
compute some scoping value — which slice of a shared dataset this change touches, say — that several
later seams all read. Without a registry for it, that computation has only two homes, and both are
wrong: inside the core (a project fact in generic code) or recomputed independently inside each seam
that needs it (three copies that drift). A context registry gives it one home on the project's side
of the line.

A seam is a readiness question about the _land itself_ ("has this been reviewed, are there open
findings, is this data change explained"), never a correctness question about the code. Each
registered entry carries its own ordering value, so a project's step can be slotted between two core
steps without the core needing to know the project's step exists at all — the core iterates the
registry in order; it never branches on what is in it. The registry that used to hold expensive
correctness gates (`prepGates[]`) was removed with the land's tests.

A project adopting this design writes its own entries in its own module, exports them, and points
the spine's configuration at that module — a map from registry name to module path, so an
unrecognised registry name is a configuration error caught at load rather than a silently ignored
key. Nothing in the generic core is edited to add a step: if adding a step required editing the
core, the step would be in the wrong place. A useful corollary is that the roster a progress display
iterates should be **derived** from the registry rather than configured beside it — two
hand-maintained lists of the same steps will disagree eventually, and the one nobody looks at will
be the stale one.

## Why the merge is never done by hand

Everything above only holds if the merge genuinely happens exactly one way, every time. A hand merge
— "just this once, I can see it's fine" — bypasses the readiness seams (nothing confirmed the review),
the seam discipline (nothing records what was skipped or why), and the queue (nothing serializes it
against a concurrent land). The moments when skipping the spine feels most justified — a
trivial-looking change, time pressure, a queue that looks quiet — are exactly the moments a silent
trunk regression gets through, because the whole point of the spine is to be the one place that
check happens regardless of how the moment feels. See [`worktrees.md`](worktrees.md) for the
working-tree hygiene the merge step itself depends on, and [`hooks.md`](hooks.md) for how a hand
merge is blocked at the tool layer rather than only discouraged in prose.

## Landing recovery under contention

**Close-out follows each authority.** Before plans-ref activation, the archive/repark, board and
dependent-plan mutations remain in the master overlay. With a ready plans store, the replayable
master overlay contains only master-owned session, batch-support and other effects; no plans-ref
publication runs inside the pre-push transform. A trunk race rebuilds this pure overlay against
the new tip. After the merge is verified and its queue slot released, archive/repark, board and
dependent promotions publish idempotently to the plans ref. Their separate receipt is keyed to
the work and confirmed merge. A sealed master overlay alone does not set external `closedOut`.
No rejected merge archives or promotes a plan, and recovery state survives an incomplete receipt.

Delivery checks inspect an unreferenced candidate commit of the recovered merge tree before the
overlay. Its parents are the trunk tip and the reviewed branch tip. This object is never published;
the archived note and dependent-plan provenance name the reviewed branch tip, since a commit
cannot contain its own SHA. Formatting follows the close-out overlay before the final commit.

If the process dies after the master push, first prove the merge and resume any missing plans-ref
receipt. Do not assume archival from master success, re-merge the feature or tear down its recovery
state early. Older legacy lands recover their missing master overlay through `coordWrite`.

**First, the one-command resume:** `node scripts/done-worktree.mjs <slug> --finish-close-out`. It
reads where the dead land stopped entirely from **remote** state — no tree, no local sidecar file, no
in-memory spine state, all of which are invisible to a fresh session — and finishes each remaining
step idempotently: verify the merge, release the queue slot, finish plan/board close-out on its
authority and master-owned session/support effects, then release the claim, delete the branch
remotely and locally, and remove the tree directory.
Each leftover is detected and cleared independently, so it converges from a kill at any step
boundary, and a re-run against an already-closed-out land is a no-op. This is the recovery for the
case a plain re-invocation cannot reach at all: a bare re-invoke needs the tree still registered on
this checkout, so once teardown removed it — or once the whole session died, which is the usual
shape of an unattended cloud land killed shortly after its merge — nothing else could finish the job.

It is **fail-closed** and refuses by name rather than guessing. A branch on the remote whose tip is
not an ancestor of the trunk (the shape of a live or unfinished land) is refused outright, never torn
down. So is a land it cannot prove completed through one of two independent provers — the branch's
merged ancestry, or verified archive/delivery evidence on the selected plan authority (the
archive and receipt are the remaining proof once the branch delete has run). A batch is refused by name too: its close-out
spans many items and claims, so it recovers by re-invoking the batch land, or item by item. It never
re-runs the merge, never enqueues and runs no gate.

**Only when it refuses or reports residue, finish by hand, in this order:** remove the board row;
dequeue (`node scripts/landing-queue.mjs dequeue <slug>` — the queue lives on its own coordination
ref, not on the trunk and not on the board, so read it with `landing-queue.mjs status`, never by
hand); move the work item to the archive; release the claim (confirm with the claim tool's own
status, not a raw ref listing — a released claim ref still exists, pointing at a release
tombstone); mark the session entry complete; tear down (stop tree-scoped processes, remove the
directory, `git worktree prune`, delete the local branch, delete the remote branch). A batch runs the
same steps once per member, plus its manifest and its one shared board and session entry.

**Halt shapes worth recognizing:**

- **Formatting cannot launch before the merge push** (the shared dependency install is torn).
  Repair the shared install, then re-invoke. The feature and its close-out remain unpublished.
- **The local mirror cannot fast-forward.** MAIN is never a land push source. Preserve its dirt
  and use the mirror repair procedure; an already-confirmed remote merge remains landed.
- **A merge conflict never holds the head.** The merge test finds most conflicts before the queue;
  one that appears at the head because the trunk moved during the wait releases the slot. Either way
  the seam is `LAND_BLOCKED` with the files named. Resolve it with ONE merge commit from the trunk
  into the branch (never a rebase), push once, and re-invoke; the land re-enters at the tail. The
  merge commit adds no files to the push's tests, only the author's own resolution commits do. The
  coordination-branch commit guard exempts paths identical to a merge parent, so the trunk's
  coordination documents riding the merge do not block the commit; if a formatter pass rewrote pages
  the branch never touched, discard those before pushing (the push guard names them).
- **The merge push loses a non-fast-forward race on every retry** — `LAND_BLOCKED` with the slot
  KEPT (the only stop at the head that keeps it); a plain re-invoke. Coordination
  pushes from the same session racing its own in-flight land are expected and absorbed by the retry
  loop, not something to sequence around; each lost attempt logs one line, so a real storm is
  distinguishable from the retry never engaging.
- **A head that holds too long requeues to the tail** (`LAND_BLOCKED_REQUEUED`): a head hold past
  its clock with waiters behind moves the entry to the tail in one atomic write and releases the
  mutex. An empty queue never requeues, because holding is free when nobody waits.
- **Conflict triage: look for a landed twin.** During a long wait a sibling may land work your
  branch also absorbed. For each conflicted file, check what the trunk landed on it since the merge
  base; when a landed item already covers your change's intent, take the trunk's side in the
  resolution instead of shipping two implementations of one surface, then re-verify the imports of
  what you kept.
- **A conflict-resolution merge does not stale a review by itself.** Every sha-pinned marker is
  dual-pinned — the tip sha and the range patch-id — so a merge that leaves the branch's own patch
  unchanged keeps the marker current with no halt and no re-pin commit; a content change invalidates
  it, and the review is re-recorded for the new tip. Re-recording carries finding dispositions
  forward automatically when the content is provably the same.
- **A killed local land leaves debris the next land clears.** Run long lands in the background with
  the fixed cap (see `worktrees.md` § Kill-safety rules); a dead merge-tree registration whose
  directory is gone and whose metadata has sat idle is swept at the start of the next land, while a
  fresh one is spared.
- **An exit code with no seam name after teardown** usually means the land ran from a shell whose
  working directory was the tree it just removed (or a wrapper shell that teardown's process kill
  matched). The land very likely succeeded: check that the work item is archived on the trunk, the
  tree is gone and the branch is deleted, and read the land's result file instead of the wrapper's
  exit. Invoke lands from the shared checkout, and never pipe one into `tail`, which masks its exit
  code.

## What this costs

This is more machinery than a plain merge command: a registry loader, named seams, a queue, an
in-memory merge test. A small team merging a handful of branches a week may find the ceremony out of
proportion to the risk it removes — the design earns its cost at the scale of many agents landing
continuously, not at the scale of one person merging occasionally.

Running no tests at the land buys minutes-long lands at a real, accepted risk: each branch's tests
ran on their own at that branch's push, so a combination nobody tested together — this land's change
interacting badly with a sibling's change that landed in between — is not caught at land time. The
design accepts that risk deliberately and backstops it with a periodic full run outside the landing
path that pools every red of a day into one work item, rather than trying to close the gap at land
time (the tradeoff is discussed further in [`cloud-drains.md`](cloud-drains.md)). The backstop only
works while that periodic run actually goes green on a healthy trunk; a run that is red every day
for its own reasons protects nothing.

The spine can only serialize what actually calls it. A merge performed by some other path entirely
bypasses every guarantee described here; that hole is closed, to the extent it can be, at the
guard-hook layer rather than inside the spine itself (see [`hooks.md`](hooks.md)).

Finally, determinism has an authoring cost of its own: every new project-specific step has to be
written as a pure function matching the registry's contract — `{ ok, seam, detail }` out, no hidden
side effects on failure — rather than as an ad hoc `if` branch dropped into the sequence. That is a
real interface to learn and keep stable, and it is deliberately less convenient than the alternative
it replaces.

## Commands

A land is one call. It runs every phase in order and either completes or halts, printing the seam
name and a nonzero exit code:

```bash
node scripts/done-worktree.mjs <slug>
```

Resolving a halt and continuing is the same command, bare, or with the seam named back to it where
that seam has a resume alias:

```bash
node scripts/done-worktree.mjs <slug> --resume <SEAM_CODE>
```

A dry run prints the phase sequence and every seam the spine would consult, without touching
git or running anything expensive — useful for checking that a newly registered project step lands
where it was meant to:

```bash
node scripts/done-worktree.mjs <slug> --dry-run
```

A dry run's interesting outcomes — a merge conflict, a queue position, a recorded review verdict —
are scripted by test fixtures through `DW_FAKE_*` / `DW_TEST_THROW` environment variables. Exactly
one module reads them: `scripts/coord/land/dry-adapters.mjs`, whose `dryGroup(env, { dry })` the
spine binds as the `dry` dependency-container group. Every phase that fakes something calls a
member of that group (`D.dry.diff()`, `D.dry.mergeFault(…)`, `D.dry.throwAt('closeout')`, …)
instead of reading the environment. Built for a real land (`dry: false`), the group never reads
the environment at all: every value member answers "unfaked" and every scripted fault is a no-op,
so a variable leaked into a real land's environment cannot steer it. A project's own fakes reach
the container the same way, as a project-private group its plugin supplies, so the core adapter
never names a project step. Two tests hold the line: `dry-adapters.test.mjs` fails on any direct
`DW_FAKE_*` / `DW_TEST_*` read in a production land module, and the eight dry-run goldens under
`scripts/coord/land/__golden__/` (run by `parity.test.mjs`) are the oracle that a change to the
wiring left every scripted outcome byte-identical.

The merge-slot queue is inspectable and, while waiting in it, leavable independently of the spine
itself:

```bash
node scripts/landing-queue.mjs status
node scripts/landing-queue.mjs dequeue <slug>
```

See [`landing-queue.md`](landing-queue.md) for the queue's own admission and fairness rules,
[`review.md`](review.md) for what a review-shaped seam expects before it clears, and
[`plan-lanes.md`](plan-lanes.md) for how a work item arrives at the spine in the first place.
