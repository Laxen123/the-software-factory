# Review as a costed step, not a ritual

Review identity uses Prettier-normalized blobs on both sides of the reviewed diff
(`rangePatchId` and `commitPatchIds`). Publishing and landing format changed regular
text files in object space, using the candidate tree's configuration and ignore
files. Formatting alone preserves the recorded review identity; authored content
changes still need review. Ignored files, binary blobs, symlinks and executable
modes retain their existing behavior. The land composes conflict recovery, the
close-out overlay and formatting before it creates the merge commit.

Treating every change identically — either a light rubber-stamp for everything, or a full expensive
audit for everything — fails in both directions. Uniform light review lets a genuine correctness bug
through on exactly the diff that needed real scrutiny, because nothing distinguished it from a
trivial rename. Uniform heavy review burns an expensive, many-agent audit on a one-line comment fix,
and the wasted cost compounds: teams that feel review is too slow or too expensive start skipping it
selectively and informally, which is worse than never having calibrated it in the first place
because now the skipping is invisible. The failure this document prevents is not "review didn't
happen" — it is "review happened, but nobody can tell how much scrutiny it actually applied, so a
rubber-stamp and a real audit are recorded identically, and a bug that should have been caught ships
with an apparently clean review sitting right next to it."

## The calibration ladder

Route each change to review effort proportional to its actual risk, not its author's mood or the
reviewer's default settings:

- **No new logic → a self-read**, not a fan-out. A pure rename, a comment or whitespace change, a
  verbatim-moved block, or the tenth identical copy of a pattern already reviewed this same change —
  none of these need a multi-agent audit. Read it yourself, record that you did, move on. "New
  logic" is any added or changed conditional, loop, data transformation, external-input parse,
  ordering assumption, or error path; when genuinely in doubt, treat it as new logic.
- **New logic → the system's default review lane.** Whatever your standard fan-out mechanism is for
  a change that actually does something new.
- **A large diff or a correctness-critical surface → the widest available lane.** Size (many files,
  hundreds of changed lines) or stakes (a shared coordination primitive, a data-mutation path,
  anything where one bug silently corrupts many records) both independently justify the heaviest
  review tier your system has.

**Re-review, after a fix round, scopes to the delta — never a full re-fan-out of the whole diff.**
Re-running every finder against the entire change on every fix round is the single most common way
calibration gets wasted in practice: one measured audit of a real review pipeline found roughly a
third of all fan-out runs were repeat runs re-confirming a tiny follow-up rather than a genuine
first pass. Scope the re-review to exactly what changed since the last one. A code-review record stays current across any commit that changes no reviewable path
(docs, plans, tests, fixtures, config, CSS and the committed dataset), across a pure rebase and across a
merge of `origin/master`. The record is keyed by the patch-id of `merge-base..tip` over the reviewable
paths, so nothing is re-pinned and nothing is carried (plan 5742; see § The review record flow). A
change to a reviewable path makes the record stale and the delta needs a new round.
Wiki, conclusion and live-check decisions also live on `coord/reviews` (plan 5787). Each
family stays current while its own patch-id key matches: conclusion covers reviewable paths plus the data-shard and lane paths the shard-directory and lane-file config keys name in the branch-tip and
base/origin-master policy configs; wiki adds both configs’ subject patterns. Writers, nudges
and land readers use the same config union (land pins master policy in its snapshot); live
check covers recipe-watched files and recipe definitions. No family needs a repin while its family key is unchanged. A change to a family’s key definition (as plan 5787 did for conclusion) stales records written under the old definition; record that family again.

A few rules keep the ladder honest in practice:

- **Pin delta ranges to explicit commits (`<sha>..<sha>`), never `..HEAD`,** whenever a review might
  run or resume outside the worktree. Resumed from a shared root checkout, `HEAD` is the trunk, the
  range resolves backwards, and the finders confidently report your own additions as reverts. If a
  delta round's findings read like your change being undone, suspect the baseline first.
- **A finding about a file the diff never touches is evidence about the branch's BASE, not about
  trunk.** A long-lived branch shows every untouched file as its merge-base left it, so a finder can
  cite perfectly accurate lines that are already false on trunk. The tell is the subject file's
  absence from the diff's own changed-file list; re-check it against trunk before dispositioning.
- **Committed data artifacts stay out of the finder diff.** Generated data, report output and lock
  files are cut when the diff is assembled — one exclude list, owned by
  `scripts/review-diff-scope.mjs` and imported by every lane, never restated in any of them — and
  the count and roots excluded are stated in the scope block every finder reads, so "data moved but
  is out of scope" stays distinguishable from "data did not change". Without the cut, one large data
  commit can blow every finder's context budget and force a full re-fan-out. A review running long is
  a scoping problem, not a timeout to raise: narrow the paths.
- **Before re-running a review that exited oddly, check its output directory first.** A complete
  findings file and stats file on disk mean the review finished — adopt it rather than paying for a
  second run.
- **An environment that cannot run the full fan-out records the downgrade honestly.** A dispatched
  worker that has no way to launch a multi-agent workflow records a single-reviewer `substitute`
  pass, labeled as exactly that; for a diff that warrants a full fan-out, the top-level session runs
  it instead.

## The fan-out shape

A full review fan-out, when one is warranted, follows a consistent shape regardless of which
specific model or tool implements it:

1. **Scope** the diff — resolve exactly which files and lines changed, explicitly, rather than
   trusting whatever the working directory happens to be sitting in (see the pitfall below).
2. **Parallel finders**, each looking through a different correctness _angle_ (logic errors,
   error-handling gaps, data races, security, the project's own known trouble spots), run
   concurrently over the scoped diff and surface candidate findings.
3. **One verifier per distinct finding location.** Rather than trusting a finder's raw output, an
   independent pass re-examines each specific `(file, line)` location a finder flagged and either
   confirms or refutes it.
4. **A sweep** for anything the per-location verification style would miss — gaps between findings,
   or issues that only show up when looking at the diff as a whole rather than location by location.
5. **Synthesis** — one coherent report out of everything the previous stages produced, findings
   ranked by severity.

**Escalate-on-refute is where the real cost saving comes from.** A cheap, fast model tier does the
bulk of the work — every finder, and the first round of per-location verification — and only when
that first verifier _refutes_ a candidate finding (says "this isn't actually a bug") does a second,
more expensive and more careful model re-judge that one specific location before the finding is
dropped for good. This means the expensive tier is spent exclusively on the highest-risk decision in
the whole pipeline — throwing away a candidate finding — and never on the bulk work of generating or
confirming findings in the first place. Measured against a full expensive-tier-only fan-out, this
pattern has delivered full-tier-comparable outcomes at a small fraction of the cost, because the
expensive model's attention goes only to the specific junction where getting it wrong (silently
dropping a real bug) is worst.

**Before launching any fan-out, prove the scope in one cheap command first.** The single most common
way to get a confident, meaningless clean result is launching the review from the wrong location
entirely — a shared root checkout sitting on the trunk branch, rather than the actual branch
carrying the change — so the "diff" it reviews is empty or belongs to someone else's already-merged
work. Print the branch name and the changed-file count before trusting anything past that point; a
zero file count is the whole failure stated in advance.

## Provenance as recorded data

Recording only a bare verdict — "passed" — answers nothing useful later: passed _how_? At what point
in the change's history? By a real multi-agent fan-out, or by one person skimming the diff once?
Record, alongside the verdict, the specific commit it was taken against, which review lane actually
ran, and the fan-out counts (how many finders, how many verifiers, how many escalations to the
expensive tier). With that recorded, "was this properly reviewed" becomes a query against stored
data rather than a question that only the original session — or nobody — can answer.

**A recorded review with no declared provenance is not silently trusted as a full review** — it is
stamped, visibly, as provenance-undeclared. This does not block anything by itself, but it stops an
under-scrutinized pass from being indistinguishable from a real one later. A known, named downgrade
(for instance, a single reviewer pass run by an execution context that structurally cannot run the
full multi-agent fan-out) is honestly recorded as exactly that: weaker, and labeled so.

**The merge gate itself should be command-agnostic.** It should key only on the presence of a
current, valid review record for the change being merged — never on which specific tool or lane produced it. This
matters because it lets a system swap or add review lanes freely (a different provider, a cheaper
fallback when the primary transport is unavailable) without ever having to touch the gate that
enforces review happened. The gate's only job is confirming a review was recorded against the exact
commit being merged; deciding whether that review was rigorous enough is what the calibration ladder
and the provenance record above are for.

## Findings as data

A wrong or missing warning or log line is advisory and does not by itself block landing (2026-10-25, plan 5200 review).

Every finding a review surfaces gets an explicit **disposition** — never left implicitly "noted" and
forgotten:

- **Fixed** — addressed in this same change.
- **Deferred with a named target** — real, but out of scope for this change; captured somewhere a
  human or a future session will actually see it again, not left to memory.
- **Declined, with a reason** — a conscious call that this finding does not need addressing, stated
  plainly enough that a later reader can judge whether that call still holds.

**The merge is blocked until every single finding carries one of these three.** An undispositioned
finding sitting silently in a review's output is worse than no review at all, because it creates the
appearance of having been handled.

## Fix-now-first, and why "pre-existing" is not an excuse either way

When a finding is genuinely cheap to fix right now — the context is already loaded, fixing it does
not pull in a whole new review cycle, and it does not change the risk profile of the change already
in flight — fix it in the current change rather than deferring it. **Whether the bug is pre-existing
or newly introduced is explicitly irrelevant to this decision, in both directions**: "it was already
broken before my change" does not excuse fixing it when the fix is cheap right now, and it also does
not _obligate_ fixing every pre-existing issue a review happens to notice while looking at unrelated
code. The only question is total cost. The session that already has the context loaded is,
structurally, the cheapest possible session that will ever fix this particular finding — every
session after this one pays to re-acquire the same context from scratch, on top of the actual fix.

A closely related trap: once a change is a few fix-review rounds deep, a reviewer will start
surfacing findings about code the _current_ change never touched at all — pre-existing behavior of a
neighboring surface that merely happens to be visible in the same diff. The tell is cheap to check:
would this finding still be true with the current change's diff removed entirely? If yes, it belongs
to a different, separate piece of work — record it there, not as an obligation on the change in
front of you. Expanding a change's scope to fix every adjacent thing a reviewer happens to notice is
how a small, well-bounded change grows into an unreviewable one.

## Disposition policy

Three layers decide what happens to anything surfaced mid-work — a review finding, an incident, a
side discovery. The fix-now test decides whether it is a deferral AT ALL; the severity floor and the
debt ledger decide where a small deferral goes; the evidence floor (`plan-lanes.md` § The evidence
floor) decides whether it may become its own tracked item.

**Step 0 — the fix-now cost test, before any deferral.** Provenance is explicitly irrelevant, in both
directions: pre-existing versus introduced-by-this-diff neither obliges a new item nor excuses a
fix. The only question is total cost. Fixing now, on context already loaded, costs on the order of
tens of thousands of tokens plus a delta re-review. A separate small item costs a mint, a body, a
review pass, a cold pickup that re-acquires all of that context, its own review fan-out and its own
land — on the order of a few hundred thousand tokens, an hour of wall clock, and a human's
attention. Fix it in the current change, riding the current land, when ALL of:

- **(a) Context in hand** — the session already knows the file, the cause and the fix shape; no new
  investigation beyond what surfaced it.
- **(b) It rides the current land** — no extra land cycle; review cost is at most a delta re-review
  (and a verbatim nit fix costs nothing: record a pass at the new commit).
- **(c) It does not change the land's risk class** — no flip of the mutation banner, no escalation
  of the data-mutation scope (e.g. a read-only lane to a writing lane), no gate the land would not otherwise run, no human ruling needed, no
  blast-radius jump.

Deferring an item that passes all three is the anti-pattern this test exists to kill, so **every
deferral names the failed clause in one line** — in the disposition reason, the debt line, or the
new item's provenance. Report-don't-fix scope discipline for dispatched workers is unchanged: the
test runs one layer up, where the orchestrating session triages what its workers report.

**From round 2 on, optional findings default to a deferral.** Inside a review loop, once the
recorded round is 2 or higher, a finding tagged pre-existing or not-blocking-the-land defaults to a
deferral disposition, not a fix: fixing it inline is new code the next round's reviewers then
scrutinize, and on one measured sample over forty percent of findings dispositioned "fixed" were of
this optional kind. Must-fix findings keep "fixed" as the default at every round, and a round-1
finding of any tag still takes the plain fix-now test. The recording tool prints one warning when a
"fixed" disposition targets an optional finding at round 2 or later — a warning, never a denial.

**The deferral dispositions**, once the test fails, are exactly these: fold the work into the
current item's own scope; close it explicitly (`--wontfix "<reason>"`); file a new item
(`--plan <id>`, observed-evidence rules per the evidence floor); or one line in the running debt
ledger.

**A must-fix finding closed by hand leaves a trace.** Answering a must-fix finding `--fixed` or
`--wontfix` stores a `closure` beside the answer: the answer, the review round, the commit the
working copy stood at and, for `--fixed`, whether the named file differs from the reviewed commit.
Two warnings, never a denial: `--fixed` while the named file is unchanged, and `--wontfix` that
points at a debt ledger, which asks you to check against the base branch that the change makes
nothing worse and to say in the reason how you know. The land prints how many must-fix findings were
closed by hand and goes on. `--plan` takes a plan id of three or more digits and refuses anything
else.

**The severity floor and the debt ledger.** A coordination or infrastructure item may be minted only
when the issue **blocks lands or corrupts data**. Everything below that floor which fails the fix-now
test goes as ONE LINE into the committed debt ledger `docs/handoff/infra-debt.md` — dated, one line,
pointing at its origin — which a board-wide review pass sweeps periodically. The report
`node scripts/coord/infra-debt-report.mjs --check` gives its size, oldest line, time since the last
sweep, shape violations and duplicate clusters, and says `SWEEP DUE` when a sweep or a batch drain of
clustered lines is warranted. Writing a debt line is pre-authorized, never a question for a human.
Until the disposition tool grows a first-class flag for it, point a finding at its debt line through
the decline reason: `disposition <key> --wontfix "sub-floor → infra-debt.md <date> <slug>"`.

**Disposition the whole round in ONE call.** Each disposition invocation is one coordination write,
and dispositioning findings one at a time pays a full lock-commit-push cycle per key — measured as
the single largest class of coordination writes in one busy repository. The tool is N-ary:

```bash
node scripts/record-review.mjs disposition <key1> <key2> <key3> --fixed        # shared disposition
node scripts/record-review.mjs disposition --batch <file.json>                  # mixed round
```

`--batch` takes `[{key, kind, value?}, …]` with `kind` one of `fixed | plan | wontfix | reopen`.
Application is all-or-nothing: every key is validated before anything is written, so one bad key
applies none of them and a retry is always safe.

**Version skew when a change adds disposition vocabulary.** The recording tool and the land gate
share one "would this finding block a land" predicate, so they agree on a MATCHED pair of versions.
But the recording tool runs from the branch while the land gate runs from trunk, so a change that
adds a disposition type (or changes which tags the predicate trusts) is live on the branch before it
lands: the recorder reports "0 findings still open" under the new vocabulary while the land gate,
still running the old code, halts naming findings the new vocabulary already excused. That is
version skew, not predicate drift. Recipe: disposition the blocking findings with the PRE-EXISTING
vocabulary (`--fixed` / `--wontfix` / `--plan`), land, and the new vocabulary becomes available to
every later round once it is on trunk.

## Severity and evidence floors

Not every surfaced concern deserves the same weight, and the deciding axis is **how the problem was
found**, not how bad it sounds in the abstract:

- **Observed in the wild** — a real run produced a real wrong output, a live surface showed the bug,
  or a human directly reported it — earns its own tracked, followed-up item. This is real, confirmed
  evidence that something is actually broken for someone.
- **Noticed only while reading code** — a reviewer spotted something that _could_ go wrong, with no
  confirmation that it ever has — is real information, but proportioned lower: a single line in a
  running debt ledger rather than a whole new tracked item demanding its own future cycle. Promotion
  from ledger line to full tracked item happens only when it is later actually observed to matter.

This floor exists because a review process is, by its nature, extremely good at surfacing latent
"could go wrong" concerns, and treating every one of them as equally urgent as a confirmed live bug
floods whatever tracking system exists with items nobody can meaningfully prioritize against each
other.

## Failing-test-first for every accepted fix

Before writing the fix for any finding you accept, **write the test that reproduces it, confirm the
test actually fails against the unfixed code, then fix until it passes.** That red-to-green run is
the fix's real verifier of record — a subsequent re-review is a second, complementary check, never a
substitute for having actually run the failure and watched it go away. This matters because,
empirically, review rounds past the first are dominated by _regressions the previous fix round
itself introduced_ — a reviewer re-reading the code and pronouncing it correct has been observed to
pass an objectively still-broken fix clean, repeatedly, because a prediction about code and a
measurement of code are different things, and only the second one is reliable once a fix has already
gone through one wrong round.

On a surface with no natural test seam — pure visual rendering, live external-page behavior,
anything that cannot be asserted by a unit test — the substitute is a real run against the actual
surface: exercise the changed behavior once, for real, and name exactly what was run and what it
showed. A reviewer re-reading the change still does not count as verification in this case; the run
is what counts.

## A bounded fix-then-re-review loop

Review-then-fix-then-re-review is a valuable loop, but it does not converge to zero findings on its
own, and left unbounded it degrades: rounds beyond the first one or two are increasingly dominated
by regressions the previous round's own fix introduced, not by the original surface's genuine
problems. Set an explicit, small cap on the number of fix-and-re-review iterations one change may
run through. When the cap is hit, the exit is a deliberate choice among three, not an automatic
extension of the loop:

1. **Run it for real** — verify the disputed point with an actual measurement (a real execution, a
   staged failure test) rather than a further round of reading.
2. **Simplify or delete the fragile thing being argued about**, rather than patching it again. If
   every round is finding a new bug in the same small mechanism, the mechanism itself is very often
   the finding.
3. **Park it**, stating plainly what the reviewers claim, what you believe, and what would settle
   the disagreement — handed to a human rather than resolved by yet another automated round.

A softer companion rule: a finding that was already consciously declined once, and gets re-raised in
a later round with no new supporting evidence, is itself a sign the loop has converged — not a
reason to keep arguing it. And a single "run it for real" exit used twice in a row on the same
disputed point is itself a signal the loop is not actually converging; treat a second consecutive
instance of that exit as a forced move to one of the other two.

## Stopping rule

The first review round stays exactly as calibrated — first passes find real bugs often enough to
earn themselves. What is capped is the loop after it: **at most three fix → delta-re-review rounds
per item.** Why three: a bench over clean multi-round histories found that findings past round two
still fix real bugs about two thirds of the time (against roughly five in six in the first two
rounds), with the decline rate doubling — noisier, but not noise. Past that, findings are dominated
by regressions the previous round's own fix introduced; a review is a prediction about the code, and
dueling predictions do not settle anything.

**The cap is enforced once in the shared launcher for both review lanes.** The
`gpt-review` runner and Workflow `claude-review` launcher consult one ledger: a
LOCAL git ref, `refs/review-rounds/<item-id>`, with one commit per launch (the logic lives in
`scripts/coord/review-round-cap.mjs`). Launches one through four are permitted — the first review
plus three delta rounds — and the fifth is denied. A heartbeat plan counts per run, starting at UTC midnight after the last run’s land date, read from the Status line’s `Last run:` or derived from `Trip-date` minus the heartbeat interval while the plan is in progress. A future window start falls back to lifetime counting. The only escape is a recorded `--past-cap` reason
that starts with the ground-truth exit it takes: `run:`, `simplify:` or `park:`. A round is charged
by its IDENTITY (the resolved range, the reviewed end commit, and the path scope), not by
invocation: a review that must be resumed across several capped foreground calls reuses its round
and is never cap-denied, while a real new commit mints a fresh round the cap governs as usual.
The launcher checks resume identity first, then the cap, then the previous-round fix brief;
refusals charge no round and preserve resumable artifacts. A review-record read fault warns
explicitly that the previous-round fix-brief check was skipped for this launch and proceeds.

**Record after EVERY round, immediately.** Both runner lanes write at round end; self-attested
tiers record with `record-review.mjs`. The launcher charges its ledger before finder work and
uses the stored record's round as a floor. Historical failures to record each round also hid
warnings: one observed loop ran to nine rounds before recording. Do not wait for convergence.

**At the cap, stop reviewing and pick one, in this order:**

1. **Run it.** Verify on the real surface and count the result — re-run the affected cohort, run the
   staged-failure test, exercise the feature end to end. A run is a measurement; prefer it over any
   third opinion. Record the run's scope and result, then record a pass for the verified change
   (a self-attested record) with the run named in the plan.
2. **Simplify or delete the fragile construct** instead of patching it again. If every round breaks
   what the previous round fixed, the design is the finding.
3. **Park it** — hand the item to a human with the live disagreement stated: what the reviewers
   claim, what you believe, what a run would prove.

**The exit is a change of mode, not another round.** `simplify:` and `park:` commit to stopping;
`run:` does not, and a session can keep choosing it, one individually defensible round at a time. So
`run:` is bounded to ONE consecutive use: a second `run:` in a row is DENIED, not warned; a
`simplify:` or `park:` breaks the streak. When that denial fires, exactly two exits remain —
disposition the remainder (decline it, or route it to an item) and land, or park. Reaching for `run:`
twice in a row is itself the tell that the loop stopped converging; the decision to stop fixing and
start dispositioning is made once, not re-litigated each round.

**Three signals end the loop early** (they never extend it):

- **Blast-radius floor.** Match rounds to what a residual bug costs. A warn-only hook, a docs
  generator or a report builder fails into noise, and rarely deserves more than round one plus one
  delta; spend the cap's headroom where a bug corrupts data or blocks work. On a deterministic,
  mechanical, human-attended tool, round one plus at most one delta is the whole budget.
- **A re-raised decline is a stop signal.** A finding already declined, re-raised by a later round
  with no new evidence, is evidence of convergence.
- **Fixes that generate their own findings mean simplify.** When round N's findings are mostly about
  the mechanism round N−1 added, delete the mechanism. The worked shape: a staleness check grew a
  sub-millisecond comparison, the next round found three scaling bugs in it, and the durable answer
  was replacing the whole comparison with an exact content fingerprint.

**Counting:** only rounds that re-review new logic count toward the cap. A pass re-recorded at a
new commit for docs, config or a verbatim nit fix does not.

**Fix rounds are dispatched, not done inline.** A must-fix finding is one the adjudicator tags as
blocking the land and not pre-existing (with an absent or confirmed verdict).
`node scripts/review-fix-brief.mjs <slug> --round <n>` reads that subset from the review's output
directory (or an explicit `--round-dir` / `--record <file>`) and emits ONLY that subset, the file
allowlist derived from it, and the prior rounds' decline reasons — so a worker fixing from the brief
never sees an optional finding as work. `gpt-review` runs that command itself at the end of every
round that keeps findings and writes `review-fix-brief.md` to its output directory and to
`.scratch/gpt-review/<slug>/` (plan 5738; its `DONE` line names both). Dispatch it to a fresh worker with its model pinned and worktree isolation (or use it as the fresh
prompt on the alternate-vendor lane), then check the returned scope diff and run the delta re-review
yourself — the orchestrator never fixes the findings inline. The brief also carries two numbered
rules for the two commonest regression shapes past round one: a **sibling-site sweep** (fix every
other call site of the changed function and every other place the same pattern appears, or name it
as deliberately untouched) and a **keep-the-old-case test** (one test for the input the pre-fix code
handled correctly, so an over-correction turns red). If the fix would add a lock, a cache, a parser,
a comparison algebra, a retry loop, or more than about forty lines, the worker stops with
`SIMPLIFY: <what to delete instead>` rather than building another mechanism. Both lanes require the previous reviewed round's brief for round 2 or later only when that
round's record has must-fix findings, unless the fix delta (previous reviewed commit to current commit, never the whole reviewed range) is ten
changed lines or fewer. The brief records that round and reviewed tip; an unstamped brief or
one from another round or tip counts as absent. The denial names the brief command. Both lanes use the launcher's round-bound check; the hook retains only the built-in `code-review` tier's existing gate.

**Concurrency primitives invert part of this.** For a lock, mutex or queue, every fix round gets its
own delta re-review on the widest lane — measured, the majority of purpose-defeating bugs in such a
primitive were regressions the previous round's fix created, and they were environment facts (a
wrapper process id, a permission error, a working-directory dependence) that a heavier reasoning
model re-reading the code passes clean. Past the cap there too, the verifier of record is a test
that STAGES the failure property (a vanished root, a busy file, a queue timeout, resolving from
outside the repository as well as inside), never another read. And a tidiness cleanup on a
fail-open path is not free: it needs the same justification as a behavioral change and is a
standing candidate to decline.

## Hard failure: zero changed files is never a pass

A review that resolves its target diff to **zero changed files** is a hard error, not a clean pass —
even though "nothing to review" superficially resembles a clean result. In practice this is almost
always the wrong-checkout pitfall named above: the review was launched from a shared root checkout
on the trunk branch, rather than from the branch actually carrying the change, so the tool dutifully
reported a truthful "no differences" against the wrong baseline. Treating this as a pass would let
an entirely unreviewed change sail through with an apparently valid review record attached to it.
The one legitimate exception is a genuinely empty diff after deliberately excluding non-reviewable
artifacts (generated files, vendored data) — that stays a real pass, because in that case there is
truly nothing left that needed a human or model's attention.

## A worked shape of escalate-on-refute

Concretely: a finder on the cheap tier flags a candidate bug at a specific location. A cheap-tier
verifier looks at just that location and either confirms it (it goes straight into the report) or
refutes it (the finder was wrong, drop it) — and for the large majority of candidates, that is the
whole story, entirely on the cheap tier. Only when the cheap verifier's answer is "refuted" does a
second, independent, more expensive reviewer look at that one specific location one more time,
purely to check whether the cheap tier's refutation itself was correct. If the expensive reviewer
agrees it was a false alarm, the finding drops for good; if it disagrees, the finding survives into
the report despite having been refuted once. The expensive tier's entire job in this pipeline is
auditing refutations, never generating or confirming findings from scratch — which is exactly why it
can be small and still buy most of the benefit of a fully expensive-tier review.

## Red flags and common mistakes

| Tempting thought or mistake                                                                                                               | Reality                                                                                                                                                                                                                                                                 |
| ----------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "This is a small follow-up, but let's re-run the whole fan-out to be safe"                                                                | Scope the re-review to the delta — re-scanning the whole diff for a tiny follow-up is the single largest measured source of wasted review cost in a real audited pipeline.                                                                                              |
| "The reviewer found it, so I have to fix it in this change" — or, since I'm already here, fix every adjacent thing I notice too           | Check whether the finding would still be true with this change's diff removed. If yes, it belongs to separate work, not this change — record it there rather than fixing it now or letting it grow this change's scope.                                                 |
| "It's pre-existing, so I don't need to touch it" (or, the mirror: defer a cheap fix because the bug is "pre-existing")                    | Provenance does not excuse a cheap fix any more than it obliges an expensive one. Run the fix-now cost test, not the provenance question — the session with context already loaded is the cheapest one that will ever fix it.                                           |
| "The re-review read it and it looks right this time"                                                                                      | A reading is a prediction, not a measurement. Past round one, run the failing test and watch it go green — review rounds past the first are dominated by regressions the _previous_ fix round itself introduced.                                                        |
| "One more round should settle this"                                                                                                       | Check whether this is a second consecutive "run it for real" on the same point — that pattern is itself the sign the loop is not converging.                                                                                                                            |
| "Zero changed files means there was nothing to review, so it's a pass" (often the result of launching the review from the wrong checkout) | Almost always the wrong checkout — a shared root sitting on the trunk branch reviews an empty or unrelated diff and returns a confident, meaningless clean result. Print the branch and changed-file count first, and treat a zero count as a hard failure, not a pass. |
| "A bare 'passed' verdict is enough to record"                                                                                             | "Was this reviewed" stops being answerable later — a rubber-stamp and a real fan-out become indistinguishable. Record the commit, the lane, and the fan-out counts alongside the verdict.                                                                               |
| "I'll leave this finding noted, for later"                                                                                                | Creates the appearance of having been handled while nothing was decided — worse than surfacing no finding at all. Every finding needs an explicit disposition before the merge.                                                                                         |
| "This could go wrong, so it's just as urgent as a confirmed bug"                                                                          | Floods the tracking system with items nobody can prioritize; a latent "could go wrong" concern belongs on a lighter ledger until it is actually observed to matter.                                                                                                     |
| "Let the fix-then-re-review loop keep going until everything's resolved"                                                                  | It does not converge to zero findings on its own — an uncapped loop burns unbounded budget arguing with itself. Set an explicit cap and exit through one of the three deliberate choices when it is hit.                                                                |

## Costs and limits

Calibration only pays off if the routing decision itself is cheap and reliable — a system that
spends as much effort deciding "how much review does this need" as the review would have cost has
calibrated nothing. The escalate-on-refute pattern buys most of its savings from the cheap tier
being genuinely competent at the bulk of the work; if the cheap tier is unreliable, the savings
evaporate and the expensive tier ends up re-doing work it was supposed to only spot-check. The
bounded fix-loop trades a small, accepted risk (occasionally stopping before every last theoretical
concern is resolved) for a much larger, avoided one (a loop that never converges and burns unbounded
review budget arguing with itself). And none of this replaces the judgment call at the center:
deciding whether a given finding is worth fixing now, deferring, or declining is not something a
lint rule or a cap can make for you — the mechanisms here bound the process around that judgment;
they do not substitute for it.

## The review record flow (plan 5742)

This section owns how a code review is recorded. The two review command files
(`.claude/commands/gpt-review.md`, `.claude/commands/claude-review.md`) are thin stubs that point at
the lane sections below. Edit this file when the review lane changes. Do not edit the stubs.

**One record per plan.** A code review is stored as one JSON record at `records/<planId>/review.json`
on the coordination ref `refs/heads/coord/reviews` (`scripts/coord/review-record-store.mjs`). It is
not a `Review:` line in a session entry and it has no findings sidecar file. The record holds the
verdict, the findings with their dispositions, the review method, the fan-out counts and who wrote it.

**The verdict is computed, never chosen.** `BUGS-FOUND` if any finding is must-fix, else `NITS` if
there is any finding, else `PASS`. A session cannot pick a different verdict than its findings
compute. A `NITS` or `BUGS-FOUND` record without findings is refused.

**The record is keyed by the change, not by the commit.** The key is the patch-id of
`merge-base..tip` taken over the reviewable paths only (`reviewKeyPatchId`). A record is current for a
tip while that key still matches. So these keep a record current: a commit that touches only docs,
tests, fixtures, config, CSS or data shards, a pure rebase, and a merge of `origin/master`. A change to a
reviewable path makes the record stale, and the review must run again for the delta. There is no
repin step and no rule that carries a record from one commit to another for code review any more.
Do not look for one.

Each call to `rangePatchIdOnce` keeps its own cached result. A failed patch-id lookup is never shared with another call (operator decision 2026-08-03, plan 2743).

**A re-run at the same key merges, it never drops (plan 5779 Group B).** When any runner or self-attested tier
writes at the key the stored record already has (including `empty`, a change with no reviewable
path, because FINDINGS_OPEN reads that record too), every stored finding the new round did not
re-find is kept with its disposition, and the verdict is recomputed over the merged list. So a
replay of an older commit (`--end-ref`) can never turn an open must-fix into a PASS. The record's
`tip` only moves forward: a replay whose tip is an ancestor of the stored tip keeps the stored
`tip` and `base`. A round at a different key replaces the record, and the land's currency check
decides whether that record reviews the land's tip.

**Who writes the record.**

| Lane                                                                 | Who writes                                                      | Stamp           |
| -------------------------------------------------------------------- | --------------------------------------------------------------- | --------------- |
| `/gpt-review`                                                        | The runner, `scripts/gpt-review.mjs`, at the end of the round.  | `runner`        |
| `/claude-review`                                                     | The workflow calls `review-diff-scope.mjs finish` at round end. | `runner`        |
| Any tier without a runner (`self-read`, `substitute`, `code-review`) | The session, with `record-review.mjs <VERDICT>`.                | `self-attested` |

`--review-method gpt-review` and `--review-method claude-review` verdicts are refused from
`record-review.mjs`. Their runners write the records; `disposition` remains available for both.

**Recording a tier without a runner:**

```bash
node scripts/record-review.mjs <PASS|NITS|BUGS-FOUND> --review-method <self-read|substitute|code-review> [--findings <file.json>] [--review-stats <file.json>]
```

- `--findings` is a JSON array of `{file, line, summary, verdict, kind?}`. `NITS` and `BUGS-FOUND`
  need it. The verdict you pass must match what the findings compute, or the command refuses.
- `--review-stats` is a JSON file with fan-out counts for `code-review`. Both runner lanes
  record their own finder, verifier and adjudicator counts.
- `self-read` is for a change with no new logic. `substitute` is a hand-written review by a context
  that cannot run a fan-out. Both stay visibly weaker in the record.

**Dispositioning findings (every lane).** The land stops at `FINDINGS_OPEN` until each finding has a
disposition. The runner prints the finding keys. Do it in one call per round:

```bash
node scripts/record-review.mjs disposition <key1> <key2> --fixed
node scripts/record-review.mjs disposition <key…> --plan <id> [--observed "<pointer>"]
node scripts/record-review.mjs disposition <key…> --wontfix "<reason>"
node scripts/record-review.mjs disposition <key…> --reopen
node scripts/record-review.mjs disposition --batch <file.json>     # mixed round, still one write
```

Deferring means file a plan first (`node scripts/next-plan-id.mjs claim …`). The fix-now test in
"Fix-now-first" below comes before any deferral. A `--wontfix` reason is mandatory. Dispositions are
all or nothing: one bad key applies none of them, so a retry is always safe.

**A batch-train branch keeps ONE record, keyed by its batch slug** (S15). `reviewSubjectId(slug)` in the store is the one record-id rule every reader and writer uses: a plan slug gives its plan id (3+ leading digits), a `batch-…` slug gives the whole slug, and any other slug has no record and is refused.

**`REVIEW_NEEDED` has no `--resume` skip** (S16). A resumed land checks for a current record like a fresh one does. `FINDINGS_OPEN` never had one either. A runner re-write at the same patch-id keeps the dispositions of the findings whose keys are unchanged.

**All five families use the record store.** `records/<subject>/<family>.json` holds `review`,
`wiki`, `conclusion`, `liveCheck` or `acceptance`. Wiki, conclusion and live check store the writer's decision as `verdict` and
preserve the pages, reason, refuter detail or judge/recipes/evidence text in `detail`. Their
writers are `record-wiki.mjs`, `record-conclusion.mjs` and `record-live-check.mjs`, with
`writer.kind: self-attested`. Review alone computes its verdict from findings. Wiki and
conclusion keep the WIKI_CHECKPOINT and CONCLUSION_REVIEW gates; live check stays advisory.
There is no session-entry fallback and no repin step.

**Acceptance (plan 7531).** `node scripts/coord/acceptance-check.mjs <slug>` compares the whole
branch with the plan. A batch slug reads every member plan. The runner uses one fresh Opus at
high effort through `claude -p` with read-only tools. It answers each acceptance line
`met`, `not met` or `cannot tell from the branch` with evidence, and lists changed files
outside `## Files this plan changes`. For older plans it can read numbered or bulleted lines
under an `Acceptance…` or `Done when` heading.

The command works from any checkout of the repository: it finds the work copy whose branch is
`worktree-<slug>`, judges that branch and prints the path when it is another folder (plan 8307).
It stops with one error line, no model call and no record when no work copy has that branch checked
out, or when the branch holds no change against `origin/master`. An older record stays as it was.
A replay names its own commits and looks up no work copy.

Only the runner writes `acceptance` records on `refs/heads/coord/reviews`. The verdict is
`ALL-MET`, `GAPS` or `NOTHING-TO-COMPARE`, and `findings` stays empty. The all-paths patch-id
and the acceptance-section hash in `contentFingerprint` both have to match for the record to
be current at land. Replay with
`node scripts/coord/acceptance-check.mjs --plan <id> --tip <sha> --base <sha> [--plan-text-file <path>] --no-record --out <dir>`
to write the result locally.

**Plan decisions and joined findings (plan 7531).** After adjudication and before the noise mark,
`gpt-review` makes one extra call on the adjudicator's seat. It sees the plan's
`## Session decisions`, `## Operator rulings`, `## Boundaries`, `## Acceptance`, and the
do-not-touch part of `## Execution notes for the drain`. A finding that disputes a decision
can carry a `planDecision` tag with `planId`, `section` and `quote`. The runner checks the
quote against the sections it sent.

The same call identifies findings that describe one defect. The runner stores one finding,
choosing a must-fix copy first, and keeps the other copies in `copies`. A joined finding
carries a plan-decision tag only when every copy has a checked quote. An answer to any copy
applies to the joined finding. Use `node scripts/record-review.mjs disposition <copy-key> …`
to answer it by copy key. Only runner-written records can carry these fields.
Set `GPT_REVIEW_PLAN_DECISIONS=0` to skip the extra call. The `/claude-review` fallback
omits both features.

**Round-end parking.** Both runners write the review record first. After parking, the round end
re-checks the subject's own earlier lines. A changed line goes to a one-shot reader. Deletion
requires a fixed verdict with a quote found word for word in the code shown. The step can never
fail the round. See the project's disposition policy for plan-decision tags.
A leftover about tidying (`kind: cleanup`) or test cost (`kind: test-cost`) stays in its review
record and gets no ledger line: its `wontfix` reads `no ledger line: tidying, kept in the review
record` (or `test cost`). It is about wrong behaviour all the same, and gets a line, when it is tagged
`blocksLand: true` (a missing tag counts as true) or when a copy joined to it came from a finder that
looks for wrong behaviour (`kindWithoutLedgerLine` in `scripts/coord/review-markers.mjs`, plan 9443).
Other tagged advisory or fastlane non-must-fix findings get a ledger pointer in
`docs/handoff/infra-debt.md` unless the runner marked them as one of the operator's noise kinds (the `[review findings]` lines of
`docs/handoff/noise.md`, read from `origin/master`): a marked finding gets no ledger line and its
`wontfix` points at its noise line, `noise.md <date> <slug>` (plan 6584). Only the `gpt-review`
runner marks; a must-fix finding is never marked. Must-fix findings
stay open. The runner reads the ledger from fetched `origin/master` and publishes the lines to
master before recording each `wontfix` ledger pointer. It mints no plan. Retries dedupe by source
plan id and finding key and preserve concurrent dispositions. A later finding can share an earlier
standing line only when exactly one line for the same subject has the same original summary after
ledger normalization. Git must map its valid anchor precisely to the same current file within
30 lines. The runner checks the earlier line against the publication blob and writes a new dated
line and pointer if the match is uncertain or the earlier line changed. New lines name the
reviewed commit. A parking failure keeps the record
and prints `node scripts/park-review-findings.mjs <subject> --repo <path>` (`--dry` previews the
lines and dispositions). If dispositions fail after publication, the error names the slugs already
written so the retry can reuse them.
`review-diff-scope.mjs finish` then exits 6 instead of 0, still printing its JSON result with
`parking: {ok: false, reason, retryCommand}`, and the `/claude-review` Workflow reports the review
as recorded with parking failed and the retry, never as a completed review or a reason to re-run it
(plan 5816).

Copy-review stats carry `coverage: {range, patchId, files}` into the record. For a copy bundle,
the patch-id identifies the rendered rows, appendix and chunk layout; the file set includes both
rows and appendix. Checkpoints and stale-artifact cleanup use that coverage, with no separate
bundle fingerprint field.

**The round counter** lives in the record. Record after every round, right away, on every lane (see
"Stopping rule").

## The /gpt-review lane

Review routing, fallback and provenance are owned by [review calibration](../runbooks/review-calibration.md). Current models, angle routing and concurrency are defined by the [review runner](../../scripts/coord/gpt-review.mjs) (`MODEL_LUNA`, `MODEL_SOL`, `FINDERS`, `FINDER_ANGLE_MODELS`, `DEFAULT_CONCURRENCY`). The runner bootstraps codex from the configured auth secret when needed.

Evidence basis: `output/reports/gpt56terra-finder-bakeoff-2026-07-30/verdict.md` + wiki `concepts/bake-offs.md` entry `codereview-finder-gpt56terra-2026-07-30` — Luna finders (effort high) hit 17/21 across 7 frozen bake-off cases, strictly dominate Terra, and beat the Sonnet-5 baseline 8/12 vs 6/12; the two data-grounding angles (`guard-fires` + `writer-trace`) close Luna's one blind spot to Sonnet parity; Sol tied Opus-5 10/10 on the frozen adjudication replay.

**Angle roster.** Read `FINDERS` and `FINDER_ANGLE_MODELS` in the [review runner](../../scripts/coord/gpt-review.mjs) (`MODEL_LUNA`, `MODEL_SOL`, `FINDERS`, `FINDER_ANGLE_MODELS`, `DEFAULT_CONCURRENCY`). Shared correctness, cleanup and data-grounding prompts retain their independent review mandates.

Test-cost findings are advisory and never block a land. The angle flags expensive tests and recommends DROP, FOLD, SPEED UP or NO NEW TEST. It cites measured runtime facts when available. Verifiers judge whether the cheaper form tests the same behavior. The runner forces `blocksLand: false` after adjudication. CONFIRMED and PLAUSIBLE findings initially clear as `deferred-by-tag`; round end keeps them in the review record with no ledger line, unless a finder that looks for wrong behaviour reported the same thing. UNVERIFIED test-cost findings appear only in the summary, outside `findings.json`. The summary has a separate test-cost section. Stats carry `testCost: { findings, secondsFlagged, unverified }`. Disposition an acted-on finding as `--fixed` so later rounds do not re-flag the deletion.

When reducing test run time, preserve coverage for silent, costly failures such as bad data writes, lost work and wrong values on the site. Tests for failures that are obvious and cheap to spot may use thinner coverage (operator decision 2026-09-29, plan 4391).

**Grounding angle route (plans 4798 and 4809).** Current routing comes from `FINDER_ANGLE_MODELS` in the [review runner](../../scripts/coord/gpt-review.mjs) (`MODEL_LUNA`, `MODEL_SOL`, `FINDERS`, `FINDER_ANGLE_MODELS`, `DEFAULT_CONCURRENCY`). `GPT_REVIEW_ANGLE_ROUTE=0` or `--no-angle-route` restores the legacy route and arm. The route never stacks with the arm. `--no-claude-arm` still disables the arm in the opt-out lane. It changes nothing while routing is on.

The [4798 verdict](../../output/reports/4798-haiku-two-angles/verdict.md#results) records the adoption evidence. The candidate held the armed lane's catches on c3 and c4. The operator accepted the extra c4 verification load in plan 4809.

The restored Sonnet arm covers both data-grounding mandates in one call. Its candidates join the same verification stage under `finder:claude-data-grounding`. Its Claude spend is tracked separately from Codex tokens. A transport failure soft-fails and names the degraded coverage in stats and the summary. Routed runs report `claudeArm.status: retired` and print the opt-out in the summary. Explicit arm disabling reports `disabled`.

The arm retains its existing transport protections. Hooks are disabled. It runs in a disposable scratch directory with read access to the reviewed repo. The prompt uses delimited JSON. Its turn cap and model-resolution reporting stay unchanged.

User invocation: the arguments the command stub received (`$ARGUMENTS`).

Argument shape: `[--range <git range>] [--end-ref <ref>] [--concurrency N] [--out <dir>] [--repo <path>] [--no-angle-route] [--no-claude-arm] [--no-gate-prep]`. All flags are optional.

The shared launcher in `scripts/coord/review-diff-scope.mjs` resolves range and Git filenames;
its cap phase charges a round only after path narrowing leaves a review to run. The runner
and Workflow CLI both use the same cap (exit 5); the hook writes no launch ledger for either runner lane. Path policy
lives in `reviewable-paths.mjs`: finder diffs exclude only data artifacts (the shared core
list plus configured data roots). Tests, fixtures, docs and config remain visible to finders.
The land predicate separately exempts tests and fixtures from requiring a verdict, and the
shared core data exclusions also apply to it.

`--repo <path>` names the checkout to review. Without it, the runner uses the current directory's repo. Use it when the branch lives in another worktree. `--range` defaults to `origin/master...HEAD`. `--end-ref <ref>` pins reads to a historical commit for a frozen replay. Omit it for a live branch review. A replay of an older commit may replace a newer record; that is fail-safe, because the land decides currency by the record's reviewable patch-id against the land's tip (an older record can only halt the land with REVIEW_NEEDED, never pass an unreviewed tip). `--concurrency` defaults to `DEFAULT_CONCURRENCY` in the [review runner](../../scripts/coord/gpt-review.mjs) (`MODEL_LUNA`, `MODEL_SOL`, `FINDERS`, `FINDER_ANGLE_MODELS`, `DEFAULT_CONCURRENCY`). `--out` defaults to `.scratch/gpt-review/<slug>` in the reviewed repository (an ad-hoc branch uses its branch name). Explicit output directories remain supported; stats identify the slug, reviewed tip and round.

`GPT_REVIEW_ANGLE_ROUTE=0` or `--no-angle-route` restores the legacy route and Sonnet arm. `--no-claude-arm` disables that restored arm and changes nothing while routing is on.

### What to do

1. Run the runner directly — it is a plain Node CLI (no Workflow tool needed, so a dispatched subagent can run this itself, unlike `/claude-review`):
   ```bash
   node scripts/gpt-review.mjs --range "origin/master...HEAD" --out .scratch/gpt-review/<slug>
   ```
   Pass through whatever the invocation arguments specified (a narrower `--range`, an `--end-ref` for a historical replay, etc.). Every codex call pins `-c model_reasoning_effort="high"` — codex silently defaults to MEDIUM when that flag is omitted, so never drop it.
2. **Exit code 0** — the run completed (with or without findings; findings are the point, not a failure). Read `<out>/findings.json` and `<out>/summary.md`.
   **Exit code 2** — the review cannot be trusted. Two causes, told apart by the error text: (a) codex itself unusable (binary unresolved, or the very first call spawn-failed) → fall back to `/claude-review`; (b) one or more FINDER calls failed (timeout / transient transport blip) — an angle with zero coverage must not read as a clean angle, so the runner refuses to report. For (b), re-run ONCE with the same `--out` (errored calls are never checkpointed as final, so only the failed calls re-run); if it exits 2 again, fall back to `/claude-review`.
   **Exit code 8** (`EXIT_RECORD_FAILED`) — the review finished and its artifacts (`findings.json`, `summary.md`, `stats.json`) are kept in `<out>`, but the review record was NOT written (no plan id for the branch, or the reviews ref could not be read or pushed). A review whose record did not land must not look like a recorded review. Fix the cause and re-run with the same `--out` (the checkpoint makes that cheap); pass `--no-record` only for a deliberately unrecorded run (tests, dry runs), which skips the write and prints `Review record: NOT WRITTEN (--no-record).`
   **Exit code 3** — the range resolved to ZERO changed files, so nothing was reviewed. This is a HARD FAILURE, never a PASS: it leaves no `stats.json` in `<out>` — none is written, and a stale one an earlier run left in the same (slug-keyed) `--out` directory is deleted, along with that run's `checkpoint.json` + `raw/` so a corrected re-run cannot resume another range's cached answers — so the run cannot be recorded. Almost always the wrong checkout — the review was launched from the main tree (which sits on `master`) while the diff lives on a worktree branch. The error names the worktrees that DO carry commits ahead of `origin/master` and prints a ready-to-run `--repo` command for the first-ranked one (ranking is by commits-ahead only, so substitute your own path if that is not your branch). (The one legitimate empty case — every changed file is an excluded data artifact — stays exit 0 and says so.)
3. Present the result like a `/code-review` report: lead with the one-line summary from `summary.md` (files changed, candidates surfaced, findings kept), then list findings most-severe first with `file:line`, the verdict (`CONFIRMED` / `PLAUSIBLE` / `UNVERIFIED` — `UNVERIFIED` means both verification AND escalation failed on that group; it was kept rather than silently dropped, so treat it as worth a manual look), and the failure scenario. If `findings.json` is `[]`, say so plainly.
4. **The runner records the review and parks its advisory debt itself.** At the end of the round the runner computes the verdict from the findings (`BUGS-FOUND` if any must-fix finding, else `NITS` if any finding, else `PASS`) and writes the plan's review record to `refs/heads/coord/reviews`, stamped `runner`, with the fan-out counts (`f=` finders, `v=` verifiers, `adj=` escalations). The session does NOT run `record-review.mjs PASS`, `NITS` or `BUGS-FOUND` after a `/gpt-review`, and `--review-method gpt-review` is refused from `record-review.mjs`. The land gate is command-agnostic: it keys on a current record for the tip (see [the record flow](#the-review-record-flow-plan-5742)), not on which command wrote it.
5. **Disposition the remaining findings.** `findings.json` empty means the record is a clean `PASS` and there is nothing more to do. Otherwise the runner prints a key for each finding. Disposition every finding still open after round-end parking before landing, because the `FINDINGS_OPEN` gate blocks otherwise. Use one call per round:
   ```bash
   node scripts/record-review.mjs disposition <key…> --fixed   # or --plan <id> [--observed "<ptr>"] / --wontfix "<reason>" / --reopen
   node scripts/record-review.mjs disposition --batch <file.json>   # mixed round, still one write
   ```
   Plain-language rules for each kind are in [the record flow](#the-review-record-flow-plan-5742). After a fix commit, a docs-only, test-only or data-shard-only commit keeps the record current. A change to a reviewable path makes it stale: run the delta round again.

### Fallback rule

If the runner exits 2 for a codex-transport failure (not found, not authenticated, or the first call couldn't even spawn), do not loop retrying it. Say so plainly and run `/claude-review high` instead for this review round. (A finder-failure exit 2 gets ONE same-`--out` resume first — see step 2.) The record carries whichever lane actually ran: the runner stamps `gpt-review` itself, and the Workflow records its result as `claude-review` through its runner CLI. Never claim one lane for the other's review.

### Subagent note

A dispatched subagent (thin-orchestrator lanes, `execModel` drains, `/orchestrate` / `/local-drain` workers) has NO Workflow tool, so it cannot run `/claude-review` or the built-in `/code-review` — but `/gpt-review` is a plain CLI, so a subagent CAN run the real fan-out itself (finders + verify + escalate), not just a single-agent substitute. The runner records that review itself (`runner` stamp), so it is a legitimate, non-downgraded record from a subagent, unlike `substitute`. When the Codex lane itself fails, the runner's failure text names the account it ran on, and the subagent hands `/claude-review` to the session that started it. See your project's `CLAUDE.md` § Review calibration and `docs/coord/review.md` § The calibration ladder.

## The /claude-review lane

Run a code review whose **scope, every finder angle, the sweep, round-1 verifiers and synthesis run Haiku 5.5 at effort xhigh**, escalating to an **Opus adjudicator at effort high only on a REFUTE**, regardless of what model this session is on. The seats are the same at every review level. This is a pinned fork of the built-in `/code-review` workflow — the differences are the two model PINs (`PIN` = Haiku 5.5 xhigh for scope/finders/round-1 verifiers/sweep/synthesis, `ADJUDICATE_PIN` = Opus high for the refute-adjudicators) AND the two-round `verifyGroups`/`verifyOnce` escalate-on-refute flow, in `.claude/workflows/claude-review.js`. Escalate-on-refute (plan 1161, supersedes the plan-1143 full-Opus pin) spends Opus only on the risky decision — dropping a finding a verifier refuted: a round-1 REFUTE triggers one independent Opus adjudicator, and the finding is dropped only if Opus also refutes. History (the lane was `/sonnet-review` with Sonnet-high seats until plan 6059): bake-off `codereview-verifier-model-2026-06-29` found Sonnet verifiers uphold a real bug 33/33, and the old lane cost ~1.1-1.4x pure-Sonnet. Your session model is untouched.

Measured basis (plan 6059, 2026-11-13, stopped early): on frozen case c3 the Haiku-seat review caught the bug 1 of 4 runs exact (2 partial) against 0 of 5 for the Sonnet-seat review, with no rise in Opus escalations. c4 and the verifier seat were not measured; cost per review was not measured. Report: output/reports/6059-claude-review-haiku-seats/verdict.md.

User invocation: the arguments the command stub received (`$ARGUMENTS`).

Argument shape: `<level> [target]`

- `level` — `high` (default), `xhigh`, or `max`. Controls fan-out breadth (number of correctness angles, per-angle candidate cap, whether the gap-sweep runs). Finders and round-1 verifiers stay Haiku 5.5 xhigh and only the refute-adjudicators are Opus high at every level. **`max` is identical to `xhigh` in this fork** — same `LEVEL_PARAMS`, and because effort is pinned to `high` the upstream extended-thinking difference is gone too; it survives only as an accepted alias. Use `high` for routine diffs, `xhigh` for broader coverage.
- `target` — optional: a PR number, branch, ref range, path, or a free-form instruction (e.g. `only review backend/src/foo.ts`, `focus on error handling`). Omit to review the current branch diff.

### What to do

Start the workflow only from a session whose own tool list holds neither publishing family (the Artifact and Claude Docs tools): a headless `claude -p` session in the worktree started with `--strict-mcp-config` (leave `--disable-slash-commands` off, which drops the skills). A Workflow stage takes no helper type and inherits its parent session's tools, and no dispatched helper may carry the publishing tools. An interactive session holds both families and a plain `claude -p` session holds the Claude Docs tools, so neither starts it directly. Go on only when the strict parent's own init line lists no MCP server and neither family; a run whose parent was not checked is unverified and does not run.

1. Invoke the **Workflow** tool to run `.claude/workflows/claude-review.js` with `args` set to the invocation arguments string, unchanged (e.g. `"high"`, `"xhigh 1042"`, `"high only review .claude/**"`). Prefer `name: "claude-review"`; if the runtime cannot resolve the workflow by name (the backing file is `.js`, while the other workflows in this repo are `.mjs`, so name-discovery may not index it), fall back to `scriptPath` with the absolute path to `.claude/workflows/claude-review.js` in the current checkout. This command's instruction to call Workflow IS the opt-in — you do not need to ask first.
2. The workflow runs in the background and returns a structured result: `{ level, target, summary, findings[], refuted[], stats }`. Each finding has `file`, `line`, `summary`, `failure_scenario`, `verdict` (CONFIRMED / PLAUSIBLE).
3. Present the result like a `/code-review` report: lead with the one-line summary, then list findings most-severe first with `file:line`, the verdict, and the failure scenario. Note the `stats` line (finders / candidates / verifier agents / `escalated` = how many Opus adjudicator agents ran, i.e. distinct refuted locations / reported) so the cost/coverage is visible. If `findings` is empty, say so plainly.
4. **The workflow writes its own review record.** Its scope agent runs:

   ```bash
   node scripts/review-diff-scope.mjs launch --out .scratch/claude-review.patch --include-worktree [--range <range>] [--past-cap "<reason>"] [-- <paths…>]
   ```

   The launcher resolves the range, pathspecs and excluded note, enforces the shared round cap and
   previous-round brief, and writes a patch plus an adjacent `.launch.json` receipt. The final
   workflow step writes its structured findings and stats, with `round` and `coverage: {range, files}`
   from that receipt, then calls:

   ```bash
   node scripts/review-diff-scope.mjs finish --launch <patch.launch.json> --result <result.json>
   ```

   `finish` checks round and coverage, verifies the reviewed bytes still match, derives the verdict
   from findings, writes the record, and parks advisory debt through the same round-end call as `gpt-review`: method receipt,
   coverage, content fingerprint and runner stamp. A caller-stated verdict is ignored. Delta coverage
   describes the range actually reviewed; the record key still covers the plan's reviewable patch.
   `record-review.mjs <VERDICT> --review-method claude-review` refuses and names this runner path.
   After a clean `/claude-review` there is no second recording command or `/code-review` pass.

5. **Disposition every remaining open finding** using the keys in the runner's record. Use one call per round:

   ```bash
   node scripts/record-review.mjs disposition --batch .scratch/dispositions.json
   node scripts/record-review.mjs disposition <key…> --fixed
   node scripts/record-review.mjs disposition <key…> --plan <id> [--observed "<pointer>"]
   node scripts/record-review.mjs disposition <key…> --wontfix "<reason>"
   ```

   `FINDINGS_OPEN` keeps its existing meaning. All writers, including self-attested tiers, merge
   equal patch-id records inside the lease retry: stored findings and explicit dispositions survive.
   A self-attested PASS input cannot erase an existing open finding or downgrade its stored verdict.

   **Built-in `/code-review` note.** The built-in `/code-review` reports findings to the host UI, not to a file. Build the same findings file by hand from its findings (one `{file,line,summary,verdict}` per finding) and record it with `--review-method code-review`, then disposition as above.

   **Subagent-executed plans (plan 2162).** A dispatched subagent has no Workflow tool, so it cannot run this workflow or the built-in `/code-review`. Where available it CAN run the plain-CLI `/gpt-review` lane (see [The /gpt-review lane](#the-gpt-review-lane)); the runner records that review itself. Otherwise record a hand-written review honestly with `--review-method substitute [--findings …]`. It is a weaker tier, shown in the record and the land log, never a claim that a Claude Workflow ran. Routing, fallback and provenance belong to [review calibration](../runbooks/review-calibration.md).

## See also

`subagents.md` for the delegation discipline a fix-round dispatch follows; `cloud-drains.md` for how
an unattended session's own review step is scoped and recorded; `landing-queue.md` and
`land-spine.md` for how a recorded, fully-dispositioned review gates the actual merge;
`plan-lanes.md` for how a unit of work's own risk profile feeds the calibration ladder in the first
place.
