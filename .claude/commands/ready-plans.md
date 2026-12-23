---
description: Show every plan in ready/ as a scannable table — lane (claude/sol), priority, and whether a cloud drain can take it right now, with the oracle's blocked reasons as footnotes. Read-only; never stamps, claims, or moves anything.
---

# /ready-plans

**Current plan reads:** use `node scripts/plan-store-ref.mjs list --repo <checkout>`
(or `read <id-or-exact-path> --repo <checkout>`) and the read-only renderers below.
The returned snapshot owns current lifecycle/body and board state; the familiar
plan folders and board file are rendered views. Never substitute their tracked or
on-disk copies after an authority fault. Explicit historical Git/source evidence
keeps its specified commit. Continue using the existing writer commands for edits.


The twin of `/landing-queue`: that one shows what is **landing**, this one shows what is **takeable**. Renders `docs/superpowers/plans/ready/` as one boxed table instead of the two flat text lists the retired `/cloud-eligibility` printed.

User invocation: `$ARGUMENTS`

## Step 1 — print the board

Run from the repo root (`<home>\Desktop\Claude\Hobby\the project`):

```bash
# No `git fetch origin` first (plan 6155): the board's drain checker already runs its own
# `git fetch origin` (capped at 15 s; a capped-out fetch prints "origin fetch failed, board may
# be stale" on the board) plus fetches of `master` and the plans ref, and branch tips come from a
# live ls-remote, so a leading fetch only did that work twice. It took ~22 s on 2026-11-14 with
# ~5,300 coordination branches on origin and 2 s once the daily ref sweep cleared them. The
# fast-forward below only runs on a checkout sitting ON the master branch (MAIN is detached, so it
# skips), and fetches just master.
git symbolic-ref -q --short HEAD | grep -qx master && git fetch -q origin master && DONE_WORKTREE_AUTHORIZED=1 git merge --ff-only origin/master -q || true
node scripts/ready-board.mjs
```

**The renderer's stdout is invisible to the operator — a tool call result is never shown to them, only your own reply text is.** Copy its output **verbatim into your visible reply** (the table and the footnotes, not a paraphrase of the counts). A prose summary in place of the table is not a valid Step 1 — if your reply text doesn't contain the actual table, you have not completed this step. `/landing-queue` carries this same rule because it was violated three times in a row on 2026-07-26; the operator never actually saw a table.

Output shape:

```
Ready plans: 3 (claude 2 · sol 1) — 2 takeable by a cloud drain now.
┌──────┬───────────────────────────────────┬───────────┬──────┬──────────────────┬────────────────┬───────────┐
│ Plan │               Title               │   Lane    │ Prio │       Epic       │     Cloud      │   Cost    │
├──────┼───────────────────────────────────┼───────────┼──────┼──────────────────┼────────────────┼───────────┤
│ 2383 │ Infra-review-source-page-coverage │ 🟣 claude │      │ source-pages · 2 │ ✅ ELIGIBLE    │ Claude $5 │
│ 2486 │ Infra-offline-pytest-gate         │ 🟣 claude │  ⚡  │                  │ ⛔ cloud-false │ >$2       │
│ 3341 │ Infra-update-executor-lane-docs   │ 🔶 sol    │      │                  │ ✅ ELIGIBLE    │           │
└──────┴───────────────────────────────────┴───────────┴──────┴──────────────────┴────────────────┴───────────┘
⛔ cloud-false (2486) — cloudExec: false — route to a local drain
```

`Cost` is the plan's own 💰 Cost forecast banner: a split banner (plan 3748) renders both axes on one line (`Cash $5 · Claude $55`), except that cash at exactly $0 is left out (`Claude $5`, plan 8381), a legacy single-figure banner renders as one figure (`>$2` — the `>` means "at least"), and a missing/unparseable banner renders blank rather than a fabricated `$0`.

Rows with an epic come first, A to Z by epic slug, then by step within each epic. Plans with no step follow numbered steps in their epic. Ties and plans with no epic sort by priority → lane (claude, then sol) → id. The Epic cell shows `<epic> · <step>`, the epic slug alone when there is no step, or a blank when there is no epic. `Lane` is the plan's own `execModel:` stamp, not an inference (a legacy `sonnet`/`fable` stamp or none renders as `claude`, plan 4551; 🟣 claude, 🔶 sol). `(full)` on a Cloud cell means the plan needs a Full-egress runner and `(browser)` means it needs verified live headless-Chromium egress — every live drain slot is both since plan 3823, so each is provenance, not a block. **A `sol`-lane plan's `Cloud` cell behaves exactly like a claude row's now (plan 3461, reversing plan 3341's lane refusal)** — `✅ ELIGIBLE` unless the SAME generic reasons that would block any lane apply (`cloudExec: false`, unspecced, blocked-by, operator-gated, claimed). `sol` is lane-agnostic (admitted under the Claude oracle run, since there is no `--lane sol`) and this board reports it once, per `ready-board.mjs`'s own tie-break, so it never double-renders. `queue-drain.mjs` still carries the lane's own environment refusal, `sol-env-trusted` (a permanent block on a trusted/limited-egress cloud env — codex exec cannot reach `api.openai.com` there at all), but **this command can never show it**: Step 1 runs only full-egress views (`--env full` and, since plan 3823, `--env browser` as well — this board’s own note 2), and a full-egress env clears that axis. `sol-env-full-unproven` is presently unreachable code everywhere, kept only for a deliberate future re-pin of `SOL_FULL_EGRESS_CLOUD_SUPPORTED`.

Then lead with one line: "N takeable now (claude X, sol Z); the rest are CLAIMED or blocked for the stated reason." When the operator asks about ONE plan, quote just its row and expand its footnote in plain English.

## Step 2 — reading the verdicts (what each one means you should DO)

| Cell | Meaning | The action |
| --- | --- | --- |
| `✅ ELIGIBLE` | A cloud drain can take it right now | Nothing — it's in the pool |
| `🔒 CLAIMED` | A live session already holds `refs/claims/<id>` | Nothing. Not a block; hands off |
| `⛔ unstamped` | `cloudExec` unset — never adjudicated | Needs a spec-pass / board-pass to stamp it |
| `⛔ cloud-false` | Stamped local-only (rubric #1–#8) | Route it to a local drain, not the cloud |
| `⛔ unspecced` | Still a stub — a stub can't drain | Needs a spec-pass |
| `⛔ blocked-by` | A real upstream plan is still in flight | Wait for the upstream to archive |
| `⛔ operator-gated` | The plan routes a decision to the operator | `/unblock-lane` or a direct ruling |
| `⛔ overlap` | The plan's `## Files this plan changes` list (and nothing else in its body) shares a non-coordination file with a live in-flight plan's branch diff (plan 4340/4376); the footnote names only the in-flight plan. The shared files and counts are in the `overlap` array in the output of `node scripts/queue-drain.mjs --cloud --board --no-heal` | Wait for that plan to land; it is re-checked every drain pass. A plan with no such list is never deferred, and a wrong deferral is fixed by correcting the list, not the check |
| `⚡ overlap waived (<id>)` line under the table | A plan with a valid high priority stamp shares files with an in-flight plan, and the drain started it anyway (plan 8131); the line names the in-flight plan and the shared files, and the plan still shows `✅ ELIGIBLE` | Nothing — only the file-overlap wait is skipped, every other gate still applies and landing order is unchanged |
| `Record mail close-out` group | A delivered record-mail plan in its close-out-only phase (plan 8131); it is continued locally by the record-mail close-out command, never built again, and no cloud drain, batch or local pickup selects it | Nothing here — the inbox session resumes it |
| `⛔ browser-env` | A lower-rung run said the plan needs live headless-Chromium egress | Nothing. Since plan 3823 the browser view admits it, so this code should never survive onto a printed row — if one does, the board’s browser run is not covering that plan’s lane |

`execModel: sol` (plan 3461) carries no lane-specific cell of its own anymore — a `sol` row hits the same rows above as any other lane. `queue-drain.mjs` still knows `⛔ sol-env-trusted` (a permanent refusal on a trusted/limited-egress cloud env) and the presently-unreachable `⛔ sol-env-full-unproven`, but this command’s invocations are all full-egress (`--env full` and `--env browser`), so neither is ever triggered — see the note under the sample table above.

`CLAIMED` takes precedence over a block: once a session holds the plan, its cloud verdict is moot. Rubric numbering for the `cloud-false` parentheticals: `docs/coord/cloud-drains.md` § The cloudExec stamping rubric.

## Rules

- **Read-only.** This never stamps, claims, moves, or promotes anything. A wrong-looking `cloudExec` or `execModel` is fixed by a spec-pass / board-pass re-adjudication, never from here. To CHANGE which plans are eligible you stamp them, which is a different flow.
- **A `sol`-lane row is drain-claimable now (plan 3461, reversing plan 3341)** — it is takeable exactly like a claude row, and if it never shows `✅ ELIGIBLE` the reason is the SAME generic gate that would block any lane (`cloudExec: false`, unspecced, blocked-by, operator-gated, claimed), fixed the same way — a re-adjudication via spec-pass / board-pass, not a lane-level exclusion.
- **No fabrication.** Every line traces to the renderer output. If `ready-board.mjs` errors, report the error rather than guessing the board — in particular it refuses to print at all when the plan stamps are unreadable, because a stamp-less board would silently file every plan under the default lane (the 2026-07-19 misreport).
- **The list is a live snapshot** of `ready/` as of the fetch; it shifts as drains claim and land.
- **the project only.** Measured 2026-07-26 (plan 2488): a sibling repo's `queue-drain.mjs` has drifted out of sync with its own `build-index-lib.mjs` and dies before any stamp is read.

## Provenance

Supersedes the `/cloud-eligibility` skill (plan 2524), whose whole body was an untestable heredoc that had been hand-patched three times for one class of bug. The four regression pins it carried — the lane split, the full-env view, claims-aren't-in-the-oracle, read-the-whole-frontmatter — now live in `scripts/ready-board.mjs`'s header where `scripts/coord/ready-board.test.mjs` holds them. Retiring the old skill is plan **2525**, blocked on plan 2468's relocation of the coord skill masters.
