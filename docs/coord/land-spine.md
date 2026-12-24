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

| Phase               | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Typical stop                                                                                                                                                                                            |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Preflight**       | Resolve which work item is being landed; take the land snapshot (ONE checked fetch; the trunk and branch tips pinned to shas with their merge-base, the diff and the land policy read at the pinned trunk tip — every later step reads it, plan 5729; it also reads each landed item's claim sha once and writes it to the result sidecar, plan 5741); confirm the tree is clean, the branch is pushed and the pinned remote branch tip equals the local one, no orphan merge is left, and the trunk carries no wedge left by a prior failed land. | A dirty tree, an unpushed tip, a wedged trunk (`PREFLIGHT_FAIL`).                                                                                                                                       |
| **Readiness seams** | Confirm the review verdict applies to the pushed tip, every review finding is dispositioned, the data-provenance seams pass, and the knowledge-base decision is recorded. An optional live check is read as advisory evidence.                                                                                                                                                                                                                                                                                                                     | A missing review or open finding; a provenance or knowledge-base seam.                                                                                                                                  |
| **Merge test**      | Merge the pushed tip onto the trunk tip in memory (a merge-tree computation, no checkout, well under a second).                                                                                                                                                                                                                                                                                                                                                                                                                                    | A conflict the project recovery resolves (app-content files, plan 5285; data shard files, plan 6902) is not a halt. An unresolved conflict halts `LAND_BLOCKED` with the files named, before the queue. |
| **Queue admission** | Enter a FIFO queue for the merge slot itself. Only the merge step is serialized.                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | The queue is occupied; this is a wait, not a failure.                                                                                                                                                   |
| **Trunk merge**     | At the head: mark each item's claim LANDING (only a land in the store-mutation lane, plan 5741), check the reviewed tip, recover the merge tree if necessary, layer master-owned close-out effects onto it, format and push one merge commit. Release the slot after confirmation; finish external plan close-out.                                                                                                                                                                                                                                 | A conflict at the head halts `LAND_BLOCKED`, slot released.                                                                                                                                             |
| **After merge**     | Outside the slot: verify external plan/board close-out when the plans ref is authoritative, then release the claim by the sha the preflight read (`--force --expect-holder <claimSha>`, plan 5741), author carry-forwards, run advisory extras and tear down.                                                                                                                                                                                                                                                                                      | Remaining cleanup can be resumed with `--finish-close-out`.                                                                                                                                             |
| **Teardown**        | Remove the branch's working tree, kill any background process it started.                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Essentially never — teardown is designed not to be a judgment point.                                                                                                                                    |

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

### Acceptance at land

The advisory `acceptance-check` seam runs after the live check (plan 7531). It prints the count for
each answer, each line answered other than `met`, and the count of unplanned files. A missing
or stale record or a read fault gets one log line. The seam always clears and records its
outcome as `acceptance` in `.scratch/done-worktree-<slug>.result.json`.

### How a seam halts: a value, one exit boundary, the slot rule

A seam is emitted, then thrown. The emitter does every side effect a halt has (put each LANDING
claim back to ACTIVE, dequeue unless the seam keeps the queue slot, print the `HANDOFF:<SEAM>` line and its JSON, the
close-safety banner, the result sidecar) and then throws a typed `SeamExit` value carrying the seam
name, its exit code and its slot rule (`scripts/coord/land/seam-exit.mjs`). Nothing below the entry
calls `process.exit`:

- **Every catch that can see a seam lets it through first.** The two catches around the phases
  rethrow a `SeamExit` before any timeout, contention or crash handling, so a real seam is never
  re-emitted as `LAND_TIMEOUT` and never recorded as a crash. The best-effort wrappers (`tryStep`,
  a best-effort registry run) swallow a step's failure, never a seam.
- **One exit boundary.** The command file's entry turns a `SeamExit` into the process exit code,
  and a pre-work return (a usage refusal, the trunk re-exec's status, the close-out resume) into
  its own. The land deadline's timer cannot throw into the phases, so its `LAND_TIMEOUT` halt runs
  the same side effects and exits through that same boundary.
- **The slot rule.** A seam that keeps the queue slot (`QUEUE_WAIT`, `QUEUE_AT_HEAD`, a lost
  merge-push race at the head) is honoured by the phases' `finally`, which skips its slot release
  for that halt; every other exit path releases the slot there as a backstop.

No seam is a test result. A step that can stop a land on a test result or on a wall clock is not
added on any session's own judgment; it needs the owner's explicit yes for that step, and the spine's
own test asserts that the land invokes no test runner and no rebase.

### Halt codes and recovery

Follow the recovery printed with `HANDOFF:<CODE>`. Use `--resume <CODE> [--decision …]` only
where the command admits it. Add a row in the same change whenever you add a seam. A new step
that can stop on a test result or a wall clock requires the operator's explicit approval.

| HANDOFF code             | Exit | What to do                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------ | ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PREFLIGHT_FAIL`         | 10   | **Halt-and-fix.** Fix the named structural or environment problem, such as a dirty or detached worktree, orphan merge, unpushed tip, unreadable claim, unresolved base or health-guard refusal. Re-invoke bare.                                                                                                                                                                  |
| `REVIEW_NEEDED`          | 11   | **Judgment fork.** Review `origin/master...HEAD` using the lane for your environment and ensure the current verdict is recorded. Runner records count. An unchanged reviewable patch carries its record after a conflict-resolution merge. NITS or BUGS-FOUND clears this seam and hands findings to the findings gate. Retry bare.                                              |
| `DEPLOY_FAILED`          | 14   | **Halt-and-fix.** A confirmed failure at the post-merge deploy check, or an explicit deploy refused on credentials, tip, repo source or deploy-test grounds. Surface the printed cause to the operator. See the project's deploy procedure for tests and overrides.                                                                                                              |
| `CARRYFORWARD_AMBIGUOUS` | 15   | **Judgment fork.** A plan-body carry-forward needs a decision unless the defer mode applies. Ask the operator with at most two options per listed bullet and resume with `--decision`.                                                                                                                                                                                           |
| `PROMOTE_AMBIGUOUS`      | 16   | **Reserved.** No call site emits it. Report an occurrence as a spine bug.                                                                                                                                                                                                                                                                                                        |
| `LAND_BLOCKED`           | 17   | **Halt-and-fix.** For a conflict, use `node scripts/cut-worktree.mjs --update --dir <worktree>`, resolve in a merge commit and push before retrying from the tail. If the branch tip moved, wait for its push to settle and retry. If every merge push lost the non-fast-forward race, the slot is kept: retry bare at once. For other typed failures, follow the printed cause. |
| `QUEUE_WAIT`             | 18   | **Operational wait.** Re-invoke when near the head. For unattended waiting use `--wait-chunk` in the same turn until exit 53. Each call waits in-process up to about eight minutes and never lands or pushes. Never detach `--wait` or poll in model turns.                                                                                                                      |
| `QUEUE_AT_HEAD`          | 53   | **At head.** Run `node scripts/done-worktree.mjs <slug>` bare now. The chunk call keeps the slot.                                                                                                                                                                                                                                                                                |
| `COORD_CONTENTION`       | 22   | **Transient halt.** Inspect the printed snapshot fetch or coordination write failure. Fix any persistent cause and retry bare.                                                                                                                                                                                                                                                   |
| `ARCHIVE_UNRESOLVED`     | 24   | **Judgment fork.** Find or restore the missing plan before retrying. A sealed land stops before the push; legacy close-out may encounter this after an older merge.                                                                                                                                                                                                              |
| `STATUS_FLIP`            | 25   | **Judgment fork.** Supply a `statusNote` or an `operationalStatus` verification entry, plus `closedAt` for closures. Push the correction and use the printed resume command. An operator may consciously waive the gate after confirming the flip.                                                                                                                               |
| `WIKI_CHECKPOINT`        | 26   | **Judgment fork.** Record `node scripts/record-wiki.mjs WROTE "<pages>"` or `SKIP "<why>"` for the current wiki key on the reviews ref.                                                                                                                                                                                                                                          |
| `FINDINGS_OPEN`          | 28   | **Judgment fork.** The gate reads findings and dispositions from the current review record on `refs/heads/coord/reviews`. Run `node scripts/record-review.mjs disposition <key>` with `--fixed`, `--plan <id>` or `--wontfix "<reason>"` for each open finding. Retry bare; this code has no resume alias.                                                                       |
| `LAND_BLOCKED_REQUEUED`  | 29   | **Operational wait.** The head-hold clock expired while others waited. The spine moved the entry to the tail. Finish what you were doing and let the queue come back around.                                                                                                                                                                                                     |
| `CONCLUSION_REVIEW`      | 31   | **Judgment fork.** Run the adversarial refuter for the changed world-claim field and record a current `UPHELD` verdict on the reviews ref. Before recording `UNDERDETERMINED`, attempt the project's prescribed checks and name the check that could not run or disagreed.                                                                                                       |
| `LAND_TIMEOUT`           | 56   | **Operational retry.** The local deadline released the slot and mutex and wrote the result. Check its `mergeSha`, then retry bare. Read the log before a third attempt. A hard watchdog kill a minute later can leave no seam; the queue and lock stale clocks reclaim residue.                                                                                                  |

A result sidecar written before a code was retired can still carry it, so read the code as history.

The local deadline defaults to 1800 seconds and applies to the command and its synchronous Git
children. A MAIN re-exec inherits that deadline. Cloud lands and dry runs have no local deadline.
At the queue head, the spine sets LANDING on claims in the data lane and restores ACTIVE on a halt.
The board renders those claims. Lands in the free lane skip the marker. The merge push protects the
master tip from races independently of that advisory marker.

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

A project adopting this design writes its own entries in one optional plugin module
(`scripts/project/land-plugin.mjs`), which exports each entry kind and its container groups as a
named constant and assembles them in `landPlugin(spineBag)`. Nothing in the generic core is edited
to add a step: if adding a step required editing the core, the step would be in the wrong place.

### One typed composition root

The command file is the land's one composition root. At boot it loads the plugin through a guarded
dynamic import (absent means a core-only land, never an error; a plugin that exists but fails to
load fails the boot), calls `landPlugin` once, merges the plugin's entries with the core's by each
entry's `order`, and binds the dependency container once, to production adapters or, under
`--dry-run`, to the dry group.

The contracts behind that root are JSDoc typedefs, not run-time bag checks: the four entry shapes,
the seam result, the marker-family key, the spine bag every project factory receives
(`scripts/coord/land/registry.mjs`), the impl bag of the core seams (`seams-core.mjs`) and the
container (`deps.mjs`). `tsc -p scripts/jsconfig.json` checks them over the files that carry a
`// @ts-check` pragma; it runs as the print-only `typecheck-scripts` push lint, so a type error is
reported at push and never refuses one. One bag check is kept on purpose: at the plugin boundary,
the loaded module must export `landPlugin()` and its result may carry only the four registries and
`containerGroups`, because a repo using the public kit has a plugin this typecheck never sees. The
container's member manifests (`CONTAINER_READS`, asserted once at boot by `container-manifest.mjs`)
also stay a run-time check until the typecheck has a run of green days behind it. A useful corollary is that the roster a progress display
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
remotely and locally, and remove the tree directory. The claim is released by the sha the land
recorded in its result sidecar. With no recorded sha (a hard-killed land, a fresh clone, an older
sidecar), it releases the live claim only when that claim was taken before the land's own key
commit (the merge of its branch tip, or the tip itself for a cycle that merged nothing), and otherwise refuses by name (`CLAIM_SHA_UNRECORDED`) rather than release a newer claim
(plan 5741, S10).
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
hand); move the work item to the archive as delivered; release the claim, naming the claim you judged
(`release-claim.mjs release <id> --force --expect-holder <claimSha>`, the sha from
`claim-plan.mjs status <id>`; confirm with the claim tool's own status, not a raw ref listing — a
released claim ref still exists, pointing at a release tombstone); mark the session entry complete; tear down (stop tree-scoped processes, remove the
directory, `git worktree prune`, delete the local branch, delete the remote branch). A batch runs the
same steps once per member, plus its one shared board and session entry. Its membership is read
off the member claims (plan 5741); there is no manifest file to remove.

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
- **A killed local land leaves debris the next land clears.** Run a local land in the foreground
  without a `timeout` prefix. The land arms its own deadline (see `worktrees.md` § Kill-safety rules).
  The next land sweeps a dead merge-tree registration whose directory is gone and whose metadata
  has sat idle. Fresh registrations are spared.
- **An exit code with no seam name after teardown** usually means the land ran from a shell whose
  working directory was the tree it just removed (or a wrapper shell that teardown's process kill
  matched). The land very likely succeeded: check that the work item is archived on the trunk, the
  tree is gone and the branch is deleted, and read the land's result file instead of the wrapper's
  exit. Invoke lands from the shared checkout, and never pipe one into `tail`, which masks its exit
  code.

## Close-out: the delivery fact and the carry-forward sources

The close-out records a delivery fact on the archived plan (`delivery:`, closed set `delivered | not-delivered | unverified`). The project's delivery probe (`spine.landDeliveryFact`) judges the land diff and structured frontmatter keys, never prose: a plan that promised a data write its merge does not carry is `not-delivered`, and its `waiting-blocked/` dependents stay where they are, unchanged: the close-out names each one with the correction command, and the stale-blocked lint lists them (2026-12-24, plan 8627). A batch member is judged on its own commits, and a project-defined frontmatter key, set before the land, may give it a commit that names no member. A plan whose data write happens when the tool it builds runs (a rerun, a weekly batch) declares that with a project-defined frontmatter key (plan 5897; the key and its banner grammar live in the project's plans runbook): the probe keeps its fail-closed `unverified` branches and otherwise records `delivered`, so the dependents are promoted normally. A plan whose write ran and rightly changed nothing names its committed run report in a second project-defined key (plan 7915), and the probe credits it only when the land carries that report and the report states the result. The preflight prints an advisory warning, and only a warning, for such a plan with no key whose diff carries no data write.

A recorded `not-delivered` or `unverified` fact is changed by one command only, a separate mode of the land entrypoint that runs before any land startup and never queues, claims, merges, tears down or deploys (plan 8053): `done-worktree --correct-delivery <id> --report <path> [--preview]` (`scripts/coord/land/correct-delivery.mjs`). The core checks a completed, unfolded archive, its recorded two-parent merge on master and the matching land receipt; the project's `spine.correctionProof` judges the report (core default: no proof, refused). One plan-store write, recomputed on every publish attempt, carries the corrected archive (`delivery: delivered` plus a `deliveryCorrected` record), the dependents it releases through `promoteWaitingBlocked`, the old system parks it restores from plan-store history, and the receipt `delivery-correction:<id>`; a repeat publishes nothing and the result is verified by a fresh read.

Carry-forwards come from **two sources**: the session hand-off entry (bare dash bullets raise `CARRYFORWARD_AMBIGUOUS`) and the plan body's level-2 sections whose heading starts with `Carry-forward`, `What's left` or `Remaining`, read from the plan store snapshot by plan id. Both are found by one fence-aware scanner (plan 6574, `carryForwardSections` in `scripts/coord/done-worktree-lib.mjs`): the session entry and the body each read every level-2 section (the session entry else its first deeper one), each running to the next heading of the same or a higher level, with only dispositions counted under a sub-heading. A bold-wrapped marker counts, `→ open new plan (filed)` mints nothing, and the land report counts items with no disposition, skipped body mints and an unread body. In the session entry only the first section read can raise the question; from later ones the land uses the items with a disposition and prints and counts the rest. A `→ open new plan` line outside those lists is printed in the report and files nothing. An item that starts with `none` or `nothing`, or names a plan number, a debt ledger or `(filed …)`, is not counted. A follow-up an earlier close-out already filed is found in the plan store and named in the report. From the body only bullets that name a disposition are used (a bare body bullet is warned, never gated), and body `→ open new plan` bullets are used only when the session entry names none (when it names any, the session entry governs and the skipped body mints are warned), so one follow-up never mints twice; the two sources are never matched by text. `promoteWaitingBlocked` fails by name: a park whose body rewrite fails moves the plan back and records the step, a `git ls-files` failure throws a resumable error (`--finish-close-out`), and an unreadable `waiting-blocked/` candidate is listed in the land summary.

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
