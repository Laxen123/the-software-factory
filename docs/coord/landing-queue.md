# The landing queue

Work can be executed in parallel — many agents, many branches, no contention — right up until it has
to be merged back into one shared trunk. Merging is where parallelism stops being free: a merge
is computed against the trunk's current tip, and if a second merge changes that tip while the first
is still in flight, the first is now stale against a trunk that moved out from under it. Two
sessions convinced they are both about to land cleanly can leapfrog each other indefinitely — each
one's merge invalidates the other's, both keep recomputing, and no work actually lands while
wall-clock burns. The failure this queue exists to prevent is
exactly that livelock: uncoordinated parallel merges racing each other into one trunk, with no
natural way for either side to notice it lost until it has already redone the work.

## FIFO ticketing

Every agent that wants to merge first gets in line. The line is written with the same
compare-and-swap discipline described in `claims.md`: an enqueue operation appends an entry by
pushing a commit to a shared queue ref, and if a rival's append lands first, the loser's append is
rejected, re-read, and re-applied on top of the winner's — so queue order simply _is_ push order on
the shared remote, without any separate ordering field to keep consistent. Only the entry at
position one — the head — is admitted to the merge window; everyone else waits. A head never parks
mid-conflict: a conflict found at the head releases the slot, and the item re-enters at the tail
once its author has resolved it.

**What it costs:** every merge waits its turn, including a merge that touches nothing another
in-flight merge could conflict with. This looks wasteful for the "obviously safe" cases, and it is
tempting to exempt them. It doesn't work: exempting any class of merge from the queue means the
trunk can advance while a queued mutating merge is in flight, which reproduces the exact livelock
the queue exists to prevent — the whole point is that _any_ trunk advance invalidates an in-flight
merge, not just an advance from another mutating merge. The queue's cost is therefore a floor, not
a tunable: every merge, without exception, enters the queue and pays for the ordering guarantee.

Note what that "without exception" does and does not say. It is about **admission**: no class of
merge is exempt from queueing, however obviously safe it looks. It is not about **order within the
queue** — a priority entry or a stale-head demotion moves a position, it never lets anyone merge
outside the queue. Those are different guarantees, and only the first one is absolute.

**What it buys:** no two sessions ever merge onto each other's moving target. A merge either fully
lands or is cleanly rejected before it starts mutating the trunk; there is no partially-applied
state for anyone to inherit.

## The head is the one merge-window owner

FIFO order answers "whose turn is it to merge," and it is the only ordering mechanism: only the entry at
the head of the queue merges, and the merge push is a plain non-fast-forward push, so git itself
refuses it if the trunk moved underneath it. History: until 2026-10-28 (plan 5398) a second, scoped
same-machine lock sat on top of FIFO so that two merges over disjoint shards of a large shared
dataset could run at once while same-shard merges still serialized. It was retired: with one merging
head, disjoint-shard parallel merges are gone, and the head plus the refused stale push replace the
lock. The advisory board row that marks the head's tenure remains, as a cross-machine signal rather
than a lock.

## Queue slot = readiness

**A queue slot means "reviewed, done, merge now" — not "I have started landing".** The failure this
rule exists for: an item enqueues after a review, reaches the head, and then runs another review,
fixes a newly found bug and commits new code while still holding the head — every item behind it
waits on work that was not ready when it took the slot. Queue position is not readiness.

- **Enqueue only at true finality:** after the final review verdict, with every finding
  dispositioned, every readiness seam clear and the pre-queue merge test clean. The land spine
  orders all of those before its own enqueue, so an item that follows the spine cannot enqueue early
  by accident; do not enqueue intending to keep working.
- **Enqueueing without a current review is refused, not warned.** A reviewable diff whose HEAD
  carries no current sha-pinned review verdict — none at all, or one pinned to an older sha, meaning
  the item was reworked after review — is refused a slot and stops at the review seam. A
  verdict carries across a conflict-resolution merge that leaves the branch's own patch unchanged
  (same patch-id), so that merge alone never trips it.
- **Release on reopen: dequeue, not requeue; re-entry is always at the tail.** If, while queued or at
  the head, the item is reworked — a new commit changes its content, or it is reviewed again — it
  releases its slot (`node scripts/landing-queue.mjs dequeue <slug>`), does the rework outside the
  queue, and re-enters when actually ready. The head is the land mutex, not a waiting room, and an
  item carries no priority: if it was not ready when its turn came, it has no claim on the place it
  lost, so re-entry is a plain tail enqueue whether the slot was given up voluntarily or taken away
  for going stale. The spine automates the release when it detects rework (a verdict re-pin refused
  because the content changed); a rework re-entry still writes a distinct audit line, but it carries
  no position. `requeue` is not a release — into an empty queue it is a no-op, which lets an unready
  item drain straight back to the head — and belongs to the spine's own bounded in-attempt conflict
  handling, not to open-ended rework. After releasing, wait like any other waiter: attended, with
  `node scripts/landing-queue-watch.mjs <slug>`; unattended, with
  `node scripts/done-worktree.mjs <slug> --wait-chunk`. Exit 18 (`QUEUE_WAIT`) means keep waiting;
  exit 53 (`QUEUE_AT_HEAD`) means run `node scripts/done-worktree.mjs <slug>` without `--wait-chunk` now (no prefix in any environment; the land arms its own deadline, plan 5397).
  A chunk call only waits: it never merges, pushes or runs anything else (plan 4816).
- **Waiters demote a stale head mechanically.** Both wait loops try `demote` against a head that is
  hogging the slot, and the queue takes it only when every condition holds: the demoter is queued
  behind the head, the head's heartbeat is older than a fixed threshold (the spine refreshes the
  heartbeat at every step, so an active land stays fresh), the head is not actually merging, and the
  same item has not already been demoted more than a small number of times in the last day (past
  that cap, the stronger, human-confirmed removal is the recourse). A demote moves the entry to the
  tail in one atomic write and can never remove it, so a false demote costs position, never work.
- **Eviction does not need a live waiter.** Demotion and reaping otherwise fire only from inside a
  waiter's own loop, so a queue whose head and waiters are all dead sessions has nobody left to run
  them. Two closures reuse the same verdicts unchanged: every queue mutation (an enqueue always, a
  heartbeat at most every few minutes) evaluates the head after its own write, so a fresh arrival
  behind a dead head evicts it immediately; and `node scripts/landing-queue.mjs sweep [--json]` is a
  caller that is not a queue member at all — it prunes entries whose work already landed, then asks
  demote and reap _as if_ from a hypothetical tail waiter. The membership check is satisfied, never
  weakened: the ghost waiter is added to the verdict's view only, and every other condition still
  runs on the real entries. The sweep never steals (a steal needs a holder-gone assertion an
  unattended process cannot make), is idempotent and safe from any checkout, exits 0 when there is
  nothing to do and 2 only when it cannot read enough to judge. Run it on a short schedule on an
  always-on host.
- **The branch is merge-tested before it takes a slot.** The spine merges the pushed tip onto the
  trunk tip in memory (`git merge-tree`, no checkout) as the last step before the enqueue. A
  conflict is `LAND_BLOCKED` with the files named, and the item never enqueues; the author merges
  the trunk into the branch, resolves, pushes once and re-runs the land. The branch is never rebased.
- **The merge stays pinned to the tip the land validated.** A remote branch that moved past that
  tip — another push after review — is refused at the merge (`branch-tip-moved`) and the land
  restarts from the top.
- **No test runs at the head, or anywhere in the land.** The head visit is a merge and a push; the
  branch's tests ran once, at its author's push (`land-spine.md`).
- **A long quiet wait does not go stale.** The watcher, `--wait` and `--wait-chunk` all refresh the
  heartbeat at every queue position, not only near the head, so an item that waited a long time at a
  deep position is not demoted just as it arrives. The stamp says the session is alive; it never
  counts as progress.
- **For a batch slot, "done" means the whole batch is done** — every riding member green under the
  one review, any derailed member already dropped from the batch — never a batch with a member still
  running.

## Leaving the queue on rework, re-entering at the back

An item that needs more work before it can actually merge — a review finding to address, a conflict
to resolve from scratch — should not sit in the queue holding its slot while that work happens. It
leaves the queue (a deliberate dequeue) and re-enters, once ready, at the **back** — never at its
old position. Holding a slot is an implicit promise: "I am at or near the front of the line and
about to merge." Rework breaks that promise, and keeping the slot anyway means everyone behind waits
on work that has not even started yet. There is exactly one exception in the other direction: never
dequeue a slot that is actively merging — that state is owned by the process that put it there, and
only that process (or its successor, on an explicit takeover) may resolve it.

**The head is for the merge alone.** Everything that could churn happens before the enqueue, and
the slot is given back right after the merge push — close-out, deploy check and teardown run outside
it. A conflict found by the pre-queue merge test is `LAND_BLOCKED` and never enqueues; a conflict
that appears at the head because the trunk moved while the item waited, or a branch tip that moved
after the land validated it, is also `LAND_BLOCKED` and releases the slot (re-entry at the tail).
The one head stop that keeps the slot is a merge push that loses its race on every retry: the item
re-invokes at once and merges on the next attempt. A close-out that fails after the dequeue (`CLOSEOUT_UNVERIFIED`) holds no slot: the
merge is on the trunk and `--finish-close-out` finishes the bookkeeping.

## Holding the head while idle is the worst failure

Every other failure mode in this design costs the _item_ that failed something — a wasted merge, a
slot lost, a rework cycle. A head that stops making progress without releasing its slot costs
**everyone behind it**: nothing can advance until that slot clears, so one dead session can freeze
the entire queue. Every design choice downstream follows from taking that asymmetry seriously:

- Every exit path — success, failure, a deliberate hand-off, a session ending mid-task — dequeues
  before it ends the run, unless the run is actually still merging. An "I'm done, nothing more to do
  here" exit that forgets to dequeue is indistinguishable, from the outside, from a session that is
  still working; it leaves a headless slot that will eventually be promoted to head and then simply
  sits there, dead, until something notices.
- A head is judged alive or dead by an explicit **heartbeat** — a timestamp it refreshes as it makes
  real progress — never by mere elapsed time. A merge that is legitimately slow (a
  shared-dataset mutex wait, a push race) can hold the head for a while and still be perfectly
  healthy, as long as it keeps refreshing the heartbeat; only a heartbeat that goes stale past a
  defined threshold makes that slot eligible for someone else to act on.
- Recovery from a stuck or dead head is **not** one blunt "kill it" verb. A live-but-off-to-the-side
  head (not currently merging) can be nondestructively moved to the tail — cheap, reversible, and
  safe to do without much ceremony. A head that appears fully dead needs a stronger action —
  actually removing its slot — which is why that action is bounded by a stricter liveness check and,
  on the path where liveness truly cannot be proven mechanically, a human confirmation that the
  holder really is gone. No head is ever parked mid-conflict: a conflict releases the slot, so there is
  nothing to protect and nothing to pass.

## Chunked, resumable waiting

Waiting for a turn should never cost the resource that makes an agent expensive to run in the first
place. A synchronous block — an agent that just sits there, actively "thinking," until it is finally
head — burns real compute for the entire wait, and a cold, uncached wait can be an order of
magnitude more expensive to resume than a warm one. Instead, waiting is delegated to a lightweight,
external, mostly-idle poller: it checks queue status on a modest cadence (backing off further while
far from the head, tightening as the wait nears its end), and only wakes the actual reasoning agent
when something has genuinely changed — it became head, it was displaced, or the whole wait finally
timed out. A hard ceiling on total wait time exists so this never becomes an unbounded hang; past
that ceiling, the waiting agent is told plainly that it is still not head, rather than left to
guess.

Because the wait is externalized, a failure of the _poller itself_ — a crash, a sleeping machine, a
restart — can silently produce no signal at all, and an agent that "should have been woken by now"
cannot tell that apart from a legitimately long queue from the inside. The mitigation is always the
same: the queue's own status is the ground truth, resolved fresh against the shared remote
regardless of whether any particular poller is still alive, so a session that suspects it was never
woken re-checks status directly rather than trusting silence as "still queued."

## Conflicts surface before the head

The head slot is the serialization bottleneck, so conflict work must never wait for it. The land's
pre-queue merge test finds a conflict before the item ever takes a slot; a conflict the trunk
introduces during the wait shows up at the head and releases the slot at once. In both cases the
recipe is the same, and it happens outside the queue: merge the trunk into the branch, resolve,
push once (the push tests only the author's own resolution commits), re-record the review only if
the branch's patch changed, and re-run the land, which re-enters at the tail.

Nothing in the wait mutates the waiting item's tree: no waiter rebases, re-validates or re-tests a
branch while it waits.

History: until 2026-10-26 a waiter at position two or better rebased its branch in place
(pre-convergence, plan 1805) and a detached watcher re-validated a waiting branch's gates on every
trunk advance (keep-hot preparation, plan 972); both went with the land's tests and rebases.

## Stale head vs. live head, and why stealing is never automatic

The queue distinguishes "no news" from "dead" using exactly the heartbeat mechanism above, and
different recovery actions require different strengths of proof precisely because they cost
different amounts to get wrong:

- **Moving a live-but-idle head to the tail** costs that head nothing but its place in line — it can
  requeue immediately — so this can fire on a fairly generous, mechanical staleness threshold, no
  human needed.
- **Removing a slot outright** is a stronger, less easily undone action — potentially releasing
  other resources that slot was holding — so it requires clearer proof that the head is truly gone,
  not merely slow, and the strongest form of removal (displacing a head that shows every other sign
  of being mid-merge) deliberately still requires an explicit human confirmation that the holder is
  actually gone. Liveness across independent machines cannot always be proven mechanically — there
  is no universal way to reach out and ask a remote process "are you still there" — so where the
  mechanism cannot prove death, the design refuses to guess, and hands the call to a human instead.
- A softer, fully mechanical, first-line recourse exists for a head that is simply gone with no
  trace and past every other cap: it removes only the queue _entry_, nothing else, and is
  deliberately non-destructive — a head that was actually alive but merely wedged loses nothing but
  its place, exactly as if it had voluntarily left and requeued.

The general shape is: the cheaper and more reversible an action is, the more willing the design is
to let a mechanical clock trigger it automatically; the more expensive and irreversible an action
is, the more it insists on a human's explicit word that the irreversible step is actually safe.

See also: `claims.md` (the compare-and-swap discipline the queue itself is built from),
`plan-lanes.md` (the state an item is in before and after its landing), `land-spine.md`,
`worktrees.md`, `cloud-drains.md`.
