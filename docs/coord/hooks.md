# Guard hooks

A rule written only in prose — in a handbook, a runbook, a comment — is a rule that has to be
_remembered_ by whoever is acting at the moment it matters, and the moment a rule matters most is
usually also the moment attention is thinnest: under time pressure, mid-recovery from some other
problem, deep in a long session that has drifted away from what the handbook says. An agent that has
read the rule a hundred times can still skip it the one time it counts, not out of disregard but
because the situation did not visibly resemble the rule's example. A guard hook turns the rule from
something that has to be remembered into something that is simply checked, every time, by code that
runs whether or not anyone thinks to invoke it. What it prevents is not any one specific mistake —
it prevents the class of mistake where a correct, well-documented rule fails purely because nobody
happened to bring it to mind at the right moment.

## Three families

Guard hooks in this design sit at three different points in an agent's and a repository's lifecycle,
and knowing which family a given rule belongs to is most of the design work:

1. **Agent-harness hooks** run _before_ the agent's tool call executes at all — before a shell
   command runs, before a file write lands. They can deny the call outright, and because they run
   pre-execution, a denial costs nothing: the dangerous action never happened. This is the right
   family for anything that must never even be attempted, and it is the only family that can act on
   the intent of a call (the exact command text, the exact file path) rather than its aftermath.
2. **Version-control hooks** run at commit and push time, against whatever is already staged or
   about to be sent. They cannot stop a bad edit from happening — the edit already exists in the
   working tree by the time they run — but they can stop it from becoming a permanent, shared fact
   (a commit, a pushed ref) that every other agent will now see and build on.
3. **Range-scoped lint gates**, invoked from inside the push hook, examine the actual diff being
   pushed rather than the whole repository. This is what lets a gate be strict without being
   punitive: it judges only what this push is introducing, never work that was already sitting in
   the repository before this agent touched it.

The three families are not redundant with each other. A harness hook is the cheapest and fastest
place to catch a mistake, but it only sees one tool call in isolation and has no view of the
repository's actual committed state; a push-time gate is slower (it runs once per push, not once per
call) but can reason about the whole diff, cross-reference committed history, and catch a pattern
that only becomes visible once several individually-innocuous edits are considered together.

## What each guard actually prevents

The concrete guards below are drawn from one real deployment of this design; the point is not the
specific list but the _shape_ — a guard exists for a failure that was observed to actually happen,
not for a hypothetical one, and each guard's scope is narrowed to exactly that failure so it does
not become a second source of prose-shaped friction.

| Guard                              | Family                                             | Prevents                                                                                                                                                                                                                                                               |
| ---------------------------------- | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cross-owner worktree write guard   | harness (pre-write)                                | A second agent writing into a working tree it does not own, silently corrupting the owning agent's uncommitted state.                                                                                                                                                  |
| Clean-shared-checkout guard        | harness (pre-write)                                | Loose, uncommitted dirt landing in the one shared checkout that every coordination and merge operation depends on being clean.                                                                                                                                         |
| Merge-to-trunk guard               | harness (pre-command)                              | A hand-run merge or push straight to the trunk while any working tree still exists — bypassing the land spine's queue, gates, and seam discipline entirely.                                                                                                            |
| Trunk-checkout rewrite guard       | harness (pre-command)                              | A hand-run rebase, hard reset, or non-fast-forward merge run directly against the one shared checkout several agents depend on, instead of through the one sanctioned recovery tool.                                                                                   |
| Stale-lock removal guard           | harness (pre-command)                              | A raw delete of a version-control lock file — which can also delete a lock a live operation is actively using — instead of the tool that only removes a lock provably idle past a safe threshold.                                                                      |
| Unwrapped heavy-test-sweep guard   | harness (pre-command)                              | A whole-directory test sweep run without the parallelism wrapper that both speeds it up and gives it a fair scheduling slot alongside other agents' work.                                                                                                              |
| Land-timeout-shape guard           | harness (pre-command)                              | A merge-to-trunk operation launched with an ad hoc timeout value instead of the one value every long-running operator agreed the whole fleet should use — so a timed-out land is always diagnosed the same way.                                                        |
| Backgrounded-landing guard         | harness (pre-command)                              | An unattended agent handing its merge-to-trunk step to a background process and then blocking on it — a shape observed to leave the agent's own environment mid-wait with no way to notice the job finished.                                                           |
| Coordination-doc write guard       | harness (pre-write) + version-control (pre-commit) | A hand edit to a generated or multi-writer coordination document, instead of routing the change through the one tool that can make the edit atomically and without racing a concurrent writer.                                                                         |
| Archived-record immutability guard | harness (pre-write)                                | An edit to a record that has already been closed out and archived — silently changing history that other agents may already be relying on as a fixed reference.                                                                                                        |
| Range-scoped import-boundary lint  | push-time, diff-scoped                             | A module in a portion of the tree meant to be self-contained (because a test harness runs an isolated _copy_ of it) importing something outside that boundary — which works fine in the real repository and then fails only inside the isolated copy.                  |
| Range-scoped no-project-nouns lint | push-time, diff-scoped                             | A document meant to be read with zero context about this specific project quietly absorbing a fact — a name, a brand, a hostname — that only makes sense with that context, converting a reusable document back into project-specific folklore one sentence at a time. |

Several of these are deliberately **warn-only** rather than blocking: a guard that only warns is
appropriate when the mistake it is naming is a missed _opportunity_ (a hand-rolled version of a step
a purpose-built tool already does better) rather than a correctness hazard, and when blocking would
punish a genuinely one-off situation the guard's author did not anticipate. The choice between warn
and block is made once, deliberately, per guard — never left to whichever mood the guard's author
was in that day.

## The thin-dispatcher pattern

A guard hook's own entry point — the file the harness or the version-control tool actually invokes —
is kept as short as possible: read the input, call into an ordinary module, print the module's
verdict, exit. All of the actual logic — what counts as a match, what the message should say, which
edge cases are exemptions — lives in that ordinary module, which is then unit-tested exactly like
any other piece of code in the repository: constructed inputs in, an expected verdict out, no
harness, no live git operation, no tool-call machinery required to exercise it.

This matters because a hook's own dispatcher is awkward to test directly — it reads from a specific
input channel the harness provides and its correctness is entangled with the harness's exact
invocation contract — while the logic behind it, once separated out, is not awkward at all. Folding
logic into the dispatcher itself trades a small amount of directness for a permanent loss of test
coverage on exactly the code most likely to need a careful edge case fixed later.

**The pattern only works if the module layer stays self-contained.** A test harness that wants to
exercise this tooling end to end, safely, against a disposable scratch repository rather than the
real one, does so by copying the whole _tool_ tree — dispatcher and module together — into a
temporary location and running the copy there. If a module reaches outside that tree to import
something from elsewhere in the real repository, the copy breaks: the import resolves to nothing,
because nothing outside the copied tree came along. So the rule that makes the thin-dispatcher
pattern actually reliable is a layout rule sitting one level below it: **a non-test module inside
this tool tree may import only from siblings inside the same tree, plus the language's own built-ins
— never from anything outside it.** Anything a module genuinely needs from outside that boundary
arrives as an explicit parameter or through an injected dependency container, resolved by whoever
calls the module, never as a bare import reaching across the boundary. This rule is itself
mechanically enforced — a violation is caught the same way any other guard catches a violation,
rather than relying on a reviewer to notice an out-of-place import line. The numbered rules and the
gate that enforces them are in [`scripts-layout.md`](scripts-layout.md).

## Diff-scoping

A gate that judges the _entire_ repository, every time, punishes an agent for debt that was already
there before that agent touched anything — which is both unfair (the agent did not create the
problem) and self-defeating (it makes every unrelated push a referendum on unrelated history,
eventually training everyone to route around the gate rather than fix the debt it is flagging). A
diff-scoped gate instead computes the specific set of lines a given push is actually _introducing_ —
the diff against the point where this branch forked from the trunk — and judges only that. Pre-
existing debt elsewhere in the file, or in a sibling file the push never touched, is invisible to
the gate; it will be judged the day some push actually changes it, and not before. This is what lets
a gate be strict without becoming a permanent source of unrelated friction: strictness is cheap to
sustain exactly because it is scoped to what a given agent actually did.

Diff-scoping decides _which lines_ a gate judges. A second axis decides _when_ a heavy gate runs at
all, and it matters as soon as the full test suites take minutes rather than seconds and several
agents push to one trunk many times a day. Running heavy suites again and again, on every push and
again at the merge, is where most of the gate cost goes, and almost none of it buys safety. The
tiering that follows from that:

- **Cheap data and routing guards run on every push and can refuse it.** A small, named floor of
  checks costing seconds (the data written through its seam, nothing pushed to the trunk from the
  shared checkout, no shared-knowledge page on a work branch) stays blocking. Lints and type-checks
  run too, but only print.
- **A push runs the tests paired by name with the files its own commits changed, once.** A changed
  module runs its own test file, and a changed test runs itself; there is no import closure, no cap
  and no smoke set. The run has one wall clock on a shared machine; whatever has not finished is
  reported "not run, assumed green". A red is printed with two choices, fix it now or file a work
  item, and the push completes: a test never refuses a push.
- **The merge runs no tests.** It is a merge plus readiness checks. A test that has run on a branch
  has run; the trunk moving under it is not a reason to run it again.
- **Whole suites run on a schedule, as the backstop.** A full run once a day on a clean checkout is
  the catch for what a name-paired selection cannot see: a break two imports away, and two branches
  that are green alone and red together. A red day pools its reds into one work item; it never
  freezes merges.
- **No new blocking step without the owner's yes.** A step that can stop a push, a merge or a
  deploy on a test result or a wall clock is added only by an explicit decision for that step; the
  hook's own test lists the blocking guards by name, so adding one is a visible change.

Two alternatives look simpler and are worse. **Marking "this push is a merge" with an environment
flag** so the push hook knows when to run heavier tiers makes the default state "flag absent ⇒ skip",
so any failure to propagate the flag silently changes what runs on exactly the push that matters.
**Moving the paired tests themselves to a periodic schedule** (nightly, weekly) would let an
untested change rest on the trunk until the schedule runs; running them once at the author's push
keeps the feedback where the author can act on it, and the periodic full run stays the backstop,
provided a red run reports a finding and never freezes merges.

The cost, stated plainly: a defect outside a push's own name-paired tests, and a clash between two
branches, reaches the trunk and surfaces in the next scheduled run instead of at the merge. That
backstop only protects anything while the scheduled run actually goes green on a healthy trunk. And measure before tiering: a gate that emits no outcome
telemetry can only be judged on cost, never on "it has never caught anything", because nothing
recorded what it caught.

## Waiver-in-place

Every rule a lint enforces will eventually have a genuine, deliberate exception — a line that really
does need to do the thing the lint flags, for a reason a human considered and accepted. The
mechanism for that exception is a marker comment sitting directly on or immediately above the
flagged line, carrying a **non-empty reason** written in the same commit: a bare marker with no
reason does not waive anything, precisely because a marker that waives silently is indistinguishable
from a marker nobody thought about. Writing the reason inline, at the site of the exception, beats
maintaining a separate allowlist file for two reasons: the reason travels with the code it excuses,
so a later reader sees it in context instead of having to cross-reference a second document; and an
allowlist file is itself an unreviewed, growing surface that nobody re-checks once an entry is
added, while an inline waiver is re-reviewed every time the surrounding code is.

## Fail-open versus fail-closed

A guard that cannot determine, with confidence, whether the thing in front of it is safe has two
options: refuse by default (fail-closed) or allow by default (fail-open). The choice is not a matter
of house style — it follows from one question: **is there a gate downstream that will catch the same
problem if this guard lets it through?** If yes, fail open — the guard is a fast, cheap first line,
and a miss here is caught later at comparatively low cost, so an uncertain match should not block
real work over an inference the guard cannot make reliably. If no — if this guard is the only thing
standing between an unsafe action and it actually happening, with no downstream recheck — fail
closed, because a miss here is not caught anywhere.

An unattended agent makes this choice especially consequential in one specific way: a guard that
fails closed on an ambiguous case, with no human present to grant an exception, does not just delay
that agent — it parks it indefinitely on a prompt nobody is watching. That failure mode has to be
weighed explicitly against the cost of the rare false negative a fail-open choice accepts instead.

**A guard that fails open is a cost reducer, not a guarantee.** It shrinks the _frequency_ of the
mistake it targets — most instances get caught, cheaply, right at the point of the mistake — without
promising that every instance will be. Anyone relying on such a guard as the sole protection against
a given failure has misunderstood what it does; a fail-open guard earns its place by being paired
with something downstream that actually closes the gap, whether that is another gate, a periodic
full sweep, or a human review that would eventually notice the pattern.

## A pre-command guard that is cut off lets the call run

A harness hook that runs past its time limit is cut off, and the command it was guarding then runs
without the guard's answer. A pre-command guard therefore protects only as often as it finishes, and
a slow common path is a hole in the guard, not just a delay. Three rules follow:

- **Keep the common path free of process starts.** Most calls mention nothing the guard reacts to.
  Read the payload with the shell's own builtins, test it against a cheap filter, and leave before
  any interpreter, `grep` or `git` starts. Where a rule does need parsing, make one reader call that
  answers everything the guard asks, not one start per question.
- **A word a guard reacts to must be in its cheap filter, and a test pins that.** A filter narrower
  than the rules turns a rule off silently for the spelling it misses (letter case, an escaped
  character). Keep one test command per rule, written in upper and in mixed case, and add a rule's
  word to the filter in the same change that adds the rule.
- **An escape phrase counts only where the shell reads it as an assignment.** A phrase that switches
  a guard off when it appears anywhere in the command also switches it off inside a commit message, a
  comment or an `echo` argument. Count it only as an assignment in front of the command word, or
  after `env` / `export`, and share that one reading between every guard that honours the phrase.

Count the cut-offs from the session transcripts before and after a change like this; the harness
records each one next to the call it left unchecked.

## What a command guard reads

A guard that judges shell commands judges the command the shell will run, not the text that happens
to sit inside it. Both mistakes cost real work: a guard that reads a word in a note being written to
a file, in an `echo` argument or in a commit message refuses a command that does nothing, and a
guard that cannot read a variable refuses a command whose target is plain to see. The rules are:

- **Text no command runs is not judged.** A comment, the quoted argument of a command that only
  prints or writes text (`echo`, `printf`, `cat`, `tee`, `grep`), the message of a commit, tag or
  merge, and the body of a here-document with a quoted tag fed to `cat` or `tee` are blanked before
  the guard's rules read the command. A substitution inside double quotes is code and is judged on
  its own. Nothing but comments is blanked when any part of the command starts a shell, runs
  `source`, `.` or `eval`, or runs a program by its path, and nothing is blanked in a command whose
  output is piped on: a file the command just wrote, or its piped output, may be run.
- **A printed word is not a second command.** When a guard counts how often a command merges, it
  leaves out the words of a plain `echo` or `printf` whose text only reaches the screen, quoted or
  not (`echo merge=$?`). A pipe, a redirect, a group, a loop or a substitution around the print
  brings the words back into the count, since the text may then go somewhere else.
- **A fast-forward of the trunk's own remote branch is not a merge by hand.** It creates no commit
  and publishes nothing, so it passes when every merge in the command has `--ff-only`, names exactly
  that branch and carries no option that could change this, and the command holds no push and no
  redirection of the git folder. A target the guard cannot read is refused as before.
- **A directory held in a variable is read only from a plain assignment of an absolute path at the
  start of the same command, made once.** The guard then writes the literal path out where a git
  call reads it. A variable set in an earlier call is never read (the guard sees one command at a
  time, and cannot know what a later `cd` or reassignment did), and neither is one that is
  reassigned, exported, read in, built from a substitution, a tilde or a glob, or relative to a
  directory the command may change. The name does not count as used again when it is only an option
  letter (`-C`), a drive letter (`C:/`) or text inside a here-document with a quoted tag. A quoted
  Windows path with backslashes is read where the shell itself keeps the backslashes, and is written
  out with forward slashes.
- **A wrapper in front of the command is skipped in any order**: `timeout 600 env X=1 git push`
  reaches git exactly as `env X=1 timeout 600 git push` does. A directory option on the wrapper
  itself (`env -C <dir>`) is not read, so a guard that needs the directory refuses it and names the
  form it does read (`git -C <dir>`). The text of `env -S "<command>"` is split and read as the
  command, for questions about git only.
- **A push target is read by position.** The word after `push` and its options is the remote; only
  the words after it name what is pushed. A push of all branches (`--all`, `--mirror`, `--branches`,
  a lone `:` or a `*` destination that covers the trunk) and a delete of the trunk count as a push to
  the trunk. A free pass that depends on what is pushed judges the checked-out commit and every
  source the push names, together.
- **A command word hidden in a variable, a nested shell, an alias or `eval` is out of a guard's
  reach.** That is what the single-call escape phrase is for; the guard stops habits, not a
  deliberate bypass.

See [`worktrees.md`](worktrees.md) for the ownership and clean-checkout rules several of the guards
above enforce, and [`land-spine.md`](land-spine.md) for the merge-to-trunk step the merge and
timeout guards protect.

## A refusal sessions hit again and again is told at the start

A guard that refuses a command shape is right, and still costs one turn each time a session sends
the shape, reads the refusal and sends it again. When the same few refusals are hit hundreds of times
a week, the rule is also handed to every session and every helper at start, in a few plain lines, so
the first try is right. The refusal stays as the backstop: the start text prevents most first tries,
it never replaces the guard.

- **One source for the wording.** A start hook (`SessionStart` for top-level sessions,
  `SubagentStart` for every helper type) prints one constant and nothing else. It reads no file,
  starts no process, prints nothing for any other event or a bad payload, and always exits 0,
  because a blocking error from a start hook is shown to the helper it should have helped.
  A rule written only in a helper definition reaches only the types that definition covers.
- **A refusal that can be replaced by a record goes.** A guard that refuses a pipe into `tail`
  because the full output would otherwise be lost can stand down for a tool that already keeps its
  full output on disk, provided the tool prints the path of that file last, so `tail` keeps it.
- **A refusal text is true on every machine.** Name no tool version and no operating system the
  reader may not be on; keep the first sentence stable, because the count below groups refusals by
  the start of their reason.

**Counting refusals and cut-offs.** `node scripts/coord/measure-hook-cutoffs.mjs --dir <session log
folder> --since <date> --until <date>` reads the session logs and prints, for the window, the hooks
cut off at their time limit and the refusals grouped by the start of their reason: top-level and
helper counts, helpers by type, logs hit, logs hit more than once, and the commonest refused command
openings. `--folder-contains <text>` limits it to project folders whose name holds the text, and
`--since` also skips files not changed since the date; `--json` gives the same data. It writes
nothing. Run it for one window before a guard or start-text change and for an equal window after
it, and compare the two tables.
