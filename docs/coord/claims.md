# Claims: claim-before-work

When several independent agents can start work on the same backlog item at the same moment, "check
if it's taken, then start" is not safe — both agents can check, both see it free, and both start,
because the check and the start are two separate operations with a gap between them that a rival can
win. The result is duplicated work at best and two conflicting sets of edits at worst. What is
needed is a single operation that is simultaneously the check and the take, evaluated by one
authority every agent already talks to, so that exactly one of two racing agents can ever win it —
including when the two agents are on entirely different machines with no shared memory, no shared
filesystem, and no way to phone each other directly.

The current lock lives at `refs/heads/coord/claims/<id>`. Namespace details belong to
[coord-refs.mjs](../../scripts/coord/coord-refs.mjs) (`CLAIM_PREFIX`, `LEGACY_CLAIM_PREFIX`,
`claimRefCandidates`, `coordRefCandidates`). Every push to a claim ref goes through one module,
[ref-lease.mjs](../../scripts/coord/ref-lease.mjs) (plan 5741): acquire, release, the event chain
and the batch claim live there, and nothing else writes a claim ref. Read holder status with
`node scripts/claim-plan.mjs status <id>` (its `sha` field is the claim commit, `youAreHolder`
says whether it is this session's). Raw ref existence cannot establish a held claim.

## The lock is a git ref, and the push is the mutex

A claim is a named reference in the shared remote repository. Acquiring the claim means pushing a
small, uniquely-identified commit object to that ref with a **non-force** push. Git's own push
semantics do the rest:

- If the ref does not exist yet, a non-force push that _creates_ it always succeeds — there is
  nothing to conflict with.
- If a rival has already pushed to that ref, the ref has moved. A second push that still expects the
  _old_ state is rejected as **non-fast-forward** — git refuses it outright, without applying any
  partial effect.

That rejection _is_ the mutex. It is atomic, because a single push either lands completely or not at
all — there is no half-applied state to observe. It is evaluated **server-side**, by the remote the
push targets, not by comparing notes between clients, so it needs no separate lock service and no
clock synchronization between machines. And it is **cross-machine** for free: every agent, wherever
it runs, is pushing to the one remote that arbitrates the race, so two agents on two different
continents contend on exactly the same rule as two agents on the same box. The losing agent reads
who actually holds the ref, logs it, and exits cleanly — it never partially mutates anything,
because it never got as far as pushing.

Building this out of git rather than a bespoke lock service is deliberate: every agent already has
push access to the one shared remote and nothing else needs deploying, authenticating, or kept alive
as a separate process. The remote already enforces exactly the guarantee a lock needs — create, or
fast-forward, or refuse — so a purpose-built lock server would be re-implementing a guarantee that
already exists for free, with a strictly worse failure mode (a new single point of failure with its
own uptime story).

## Why the ref is branch-shaped, not a custom namespace

It is tempting to keep coordination refs out of the way, under some dedicated non-branch prefix, so
they never show up next to ordinary work branches. That is the wrong call whenever the path to the
remote runs through an intermediary — a mandatory proxy, a gateway, anything sitting between the
client and the real host — that only recognizes ordinary branch namespaces and refuses writes to
anything else outright. A claim ref that lives under an ordinary branch prefix passes through such
an intermediary exactly like any other push; a claim ref under a bespoke prefix simply never
arrives. The lesson generalizes beyond claim refs: never assume "any ref name is portable" — verify
what a mandatory intermediary in the actual deployment path will actually let through before
choosing a namespace, and prefer the boring, well-trodden shape when there is any doubt.

## Release is a tombstone, not a delete — and that changes what "the ref exists" means

The same kind of intermediary that restricts _which_ ref namespaces may be written often restricts
_which verbs_ may be used at all, refusing a DELETE outright — even against a perfectly ordinary
branch. That rules out the obvious release mechanism ("delete the ref when you're done"), so release
instead **appends another commit** to the same ref whose content marks it released — a tombstone.
The ref itself never goes away on the normal path; only its tip content changes.

This has one binding consequence every reader of a claim must internalize: **the ref existing is no
longer proof that the item is held.** The one new rule is — a claim is held unless its tip is a
recognized tombstone. An unparseable, malformed, or otherwise unrecognized tip is read as **still
held**, never as free: handing the same item to two workers is the one failure this entire mechanism
exists to prevent, so every ambiguous case resolves toward "locked," never toward "available."
Consequently, nothing may ever infer holder status from a raw listing of ref names — "does this ref
exist" and "is this item claimed" are different questions now, and only the claim tool (which reads
and interprets the tip content) can answer the second one. Actually deleting a long-tombstoned ref
is a separate, purely cosmetic garbage-collection chore that runs off the critical path — nothing
about claiming, releasing, or re-claiming depends on it ever running.

**Re-acquiring after a release** needs one more twist, because "the ref must be absent" is no longer
how emptiness is expressed. The acquiring push reads whatever is currently at the tip: absent → push
a fresh, parentless commit, exactly as the first-ever claim would; tombstone → push a commit whose
_parent_ is that tombstone, which git accepts as an ordinary fast-forward — unless a rival already
appended something first, in which case it is rejected non-fast-forward, exactly the same rejection
as an initial race; live (non-tombstone) tip → refuse immediately, without even attempting a push,
since the outcome is already known. The mutex behaves identically whether an item has never been
claimed or has been claimed-and-released a hundred times before.

**A release names the claim it ends (plan 5741).** The release takes the claim commit the caller
judged (`release-claim.mjs release <id> --expect-holder <claimSha>`) and writes the tombstone only
while the ref still belongs to that claim. If someone re-claimed in between, the release reports the
live holder and leaves it alone; it never reads a fresh holder and releases that one instead. The
command's exit code says which: 0 released (or already unheld), 1 the release push failed, 2 a usage
error, 3 the holder changed, 4 the claim belongs to another session and `--force` was not given.

## Events ride on top of the claim

A claim can carry more than "held by whom" (plan 5741). Later commits on the same ref, each a child
of the one before, record typed events: `state` (ACTIVE, PAUSED or LANDING, with the time it last
changed), `batch` (which batch the item belongs to) and `handoff` (a cloud hand-off). Each event
commit names its claim and copies the holder lines, so a reader that only looks at the tip still sees
who holds the item. The claim's identity is always the first claim commit, never the newest event:
a release or an event write names that claim sha, and a release appends its tombstone on top of the
newest event. Session state therefore lives on the claim, not beside it: a board's State column is
rendered from the owners' claims, and a PAUSED or LANDING left by a dead holder ends with that
holder's claim.

## All-or-nothing for a multi-item claim

A worker that needs to claim several related items as one unit — because they are only meaningful
worked together — does not claim them one at a time and hope. Since plan 5741 it claims the whole
bundle in **one atomic push** (`git push --atomic` over every member ref): either every ref moves or
none does. Each member's claim records the bundle it belongs to, so the membership is read off the
member claims; no separate membership file exists. If a push's status is lost, each ref is checked
on the remote. Only a server that refuses atomic pushes falls back to the older shape, one ref at a
time with every ref already won released before reporting failure; on that fallback a compensating
release can itself fail and leave a leaked claim, resolved like any other leaked claim (below).

## Dead sessions: no liveness ping, so judge by staleness — carefully

There is no persistent process to ask "are you still alive" — a claim is just a commit on a ref, and
the agent that pushed it may have crashed, finished and forgotten to release, or simply be taking a
long time. Two things do **not** by themselves prove a claim is abandoned: a claim's _age_ alone
(slow, legitimate work looks identical to a stuck one for a while), and a claim whose recorded
origin happens to match the machine you are running on (a live sibling process on the same host is
not you). The only way to positively know a claim is _yours to resume_ is to have actually won the
acquire this session, or to have the tool confirm — by comparing the claim's recorded identity
against this session's own runtime identity — that you are the holder. Everything else is, at best,
evidence toward a judgment call a human still has to make.

A companion signal — a lightweight marker specifically for "is anything live on this lane at all" —
lets a reader distinguish "genuinely idle" from "a claim I just haven't refreshed my view of"
without needing to interpret claim internals at all.

## Interpreting an acquire result

A session number is independent of the chat title. A matching title, board row, index entry or
plan folder cannot prove that you own the claim. If the result names another host, fetch origin
and surface the existing holder. A host mismatch alone never authorizes a takeover.

Use full acquire for a real pickup. The `--lock-only` flag is for tests and dogfood. It skips the
plan move, board projection and session entry, leaving no visible ACTIVE pickup in the plan lane.
A full pickup makes the worked plan visible in `in-progress/` with ACTIVE claim state.

For abandonment or landing, release the claim through the release tool. Use
`node scripts/reconcile-board.mjs` for a read-only report of claim and board drift.

## The escape hatch for a leaked claim

A claim left behind by a crashed or abandoned session is freed by an explicit, separate
**force-release** operation. The force path exists precisely because age and machine-identity
heuristics cannot reliably distinguish "dead" from "just slow," so for a human taking over a holder
that may still be alive, the judgment — "I have confirmed the holder is gone" — stays an operator
decision rather than a mechanical sweep.

One exception (plan 5741 ruling R2, narrowing plan 1957 for this tool only): the dead-claim reaper
may release a claim on its own dead-holder verdict. It keeps every liveness check it already had,
still refuses a claim that is LANDING, at the merge-queue head or PAUSED, and releases only the exact
claim sha it judged (`--force --expect-holder <claimSha>`). If anyone re-claimed after the verdict,
the release fails and the live claim stays. Any other scheduled sweep may only _surface_ a long-held
claim as worth a human look.

## Releasing a claim never strands the work

The durable product of "an agent worked on this item" is whatever it actually produced and pushed —
a branch, a set of commits, an artifact — never the claim itself. The claim is a lock over **who is
currently allowed to work on this item right now**, not a lock over the existence of the work
already done. So releasing a claim — on ordinary completion, or forcibly after confirming the holder
is dead — never deletes, hides, or endangers anything already pushed: the next claimant simply picks
up from whatever state the pushed artifact is actually in, rather than starting over. This is what
makes force-release a safe operator action rather than a destructive one: it reassigns permission to
continue, and nothing more.

See also: `plan-lanes.md` (the claim is what moves an item into the in-progress lane),
`landing-queue.md` (the separate mutex that serializes merging finished work back to trunk),
`worktrees.md`, `cloud-drains.md`.
