---
description: Default code review on LOCAL sessions and FULL-EGRESS cloud envs. By default, ten finder angles use Luna (gpt-6-luna, effort high), and writer-trace and guard-fires use Haiku 5.5. The Sonnet data-grounding arm is retired by default. GPT_REVIEW_ANGLE_ROUTE=0 or --no-angle-route restores twelve Luna angles plus the Sonnet arm. Luna verifies findings, and Sol (gpt-6.1-sol, effort high) adjudicates escalations. Luna and Sol bill the ChatGPT/Codex subscription. Haiku bills Claude quota. Test-cost findings are advisory and never block a land. Falls back to /sonnet-review on a codex transport failure. Trusted cloud envs use /sonnet-review directly. Pass [--range <range>] [--end-ref <ref>] [--concurrency N] [--out <dir>] or leave empty for the current branch diff.
---

# /gpt-review

Review routing, fallback and provenance are owned by [review calibration](../../docs/runbooks/review-calibration.md). Current models, angle routing and concurrency are defined by the [review runner](../../scripts/coord/gpt-review.mjs) (`MODEL_LUNA`, `MODEL_SOL`, `FINDERS`, `FINDER_ANGLE_MODELS`, `DEFAULT_CONCURRENCY`). The runner bootstraps codex from the configured auth secret when needed.

Evidence basis: `output/reports/gpt56terra-finder-bakeoff-2026-07-30/verdict.md` + wiki `concepts/bake-offs.md` entry `codereview-finder-gpt56terra-2026-07-30` — Luna finders (effort high) hit 17/21 across 7 frozen bake-off cases, strictly dominate Terra, and beat the Sonnet-5 baseline 8/12 vs 6/12; the two data-grounding angles (`guard-fires` + `writer-trace`) close Luna's one blind spot to Sonnet parity; Sol tied Opus-5 10/10 on the frozen adjudication replay.

**Angle roster.** Read `FINDERS` and `FINDER_ANGLE_MODELS` in the [review runner](../../scripts/coord/gpt-review.mjs) (`MODEL_LUNA`, `MODEL_SOL`, `FINDERS`, `FINDER_ANGLE_MODELS`, `DEFAULT_CONCURRENCY`). Shared correctness, cleanup and data-grounding prompts retain their independent review mandates.

Test-cost findings are advisory and never block a land. The angle flags expensive tests and recommends DROP, FOLD, SPEED UP or NO NEW TEST. It cites measured runtime facts when available. Verifiers judge whether the cheaper form tests the same behavior. The runner forces `blocksLand: false` after adjudication. CONFIRMED and PLAUSIBLE findings clear as `deferred-by-tag` at record time. UNVERIFIED test-cost findings appear only in the summary, outside `findings.json`. The summary has a separate test-cost section. Stats carry `testCost: { findings, secondsFlagged, unverified }`. Disposition an acted-on finding as `--fixed` so later rounds do not re-flag the deletion.

**Grounding angle route (plans 4798 and 4809).** Current routing comes from `FINDER_ANGLE_MODELS` in the [review runner](../../scripts/coord/gpt-review.mjs) (`MODEL_LUNA`, `MODEL_SOL`, `FINDERS`, `FINDER_ANGLE_MODELS`, `DEFAULT_CONCURRENCY`). `GPT_REVIEW_ANGLE_ROUTE=0` or `--no-angle-route` restores the legacy route and arm. The route never stacks with the arm. `--no-claude-arm` still disables the arm in the opt-out lane. It changes nothing while routing is on.

The [4798 verdict](../../output/reports/4798-haiku-two-angles/verdict.md#results) records the adoption evidence. The candidate held the armed lane's catches on c3 and c4. The operator accepted the extra c4 verification load in plan 4809.

The restored Sonnet arm covers both data-grounding mandates in one call. Its candidates join the same verification stage under `finder:claude-data-grounding`. Its Claude spend is tracked separately from Codex tokens. A transport failure soft-fails and names the degraded coverage in stats and the summary. Routed runs report `claudeArm.status: retired` and print the opt-out in the summary. Explicit arm disabling reports `disabled`.

The arm retains its existing transport protections. Hooks are disabled. It runs in a disposable scratch directory with read access to the reviewed repo. The prompt uses delimited JSON. Its turn cap and model-resolution reporting stay unchanged.

User invocation: `$ARGUMENTS`

Argument shape: `[--range <git range>] [--end-ref <ref>] [--concurrency N] [--out <dir>] [--repo <path>] [--no-angle-route] [--no-claude-arm] [--no-gate-prep]`. All flags are optional.

`--repo <path>` names the checkout to review. Without it, the runner uses the current directory's repo. Use it when the branch lives in another worktree. `--range` defaults to `origin/master...HEAD`. `--end-ref <ref>` pins reads to a historical commit for a frozen replay. Omit it for a live branch review. `--concurrency` defaults to `DEFAULT_CONCURRENCY` in the [review runner](../../scripts/coord/gpt-review.mjs) (`MODEL_LUNA`, `MODEL_SOL`, `FINDERS`, `FINDER_ANGLE_MODELS`, `DEFAULT_CONCURRENCY`). `--out` defaults to `.scratch/gpt-review/<timestamp>`.

`GPT_REVIEW_ANGLE_ROUTE=0` or `--no-angle-route` restores the legacy route and Sonnet arm. `--no-claude-arm` disables that restored arm and changes nothing while routing is on.

## What to do

1. Run the runner directly — it is a plain Node CLI (no Workflow tool needed, so a dispatched subagent can run this itself, unlike `/sonnet-review`):
   ```bash
   node scripts/gpt-review.mjs --range "origin/master...HEAD" --out .scratch/gpt-review/<slug-or-timestamp>
   ```
   Pass through whatever `$ARGUMENTS` specified (a narrower `--range`, an `--end-ref` for a historical replay, etc.). Every codex call pins `-c model_reasoning_effort="high"` — codex silently defaults to MEDIUM when that flag is omitted, so never drop it.
2. **Exit code 0** — the run completed (with or without findings; findings are the point, not a failure). Read `<out>/findings.json` and `<out>/summary.md`.
   **Exit code 2** — the review cannot be trusted. Two causes, told apart by the error text: (a) codex itself unusable (binary unresolved, or the very first call spawn-failed) → fall back to `/sonnet-review`; (b) one or more FINDER calls failed (timeout / transient transport blip) — an angle with zero coverage must not read as a clean angle, so the runner refuses to report. For (b), re-run ONCE with the same `--out` (errored calls are never checkpointed as final, so only the failed calls re-run); if it exits 2 again, fall back to `/sonnet-review`.
   **Exit code 3** — the range resolved to ZERO changed files, so nothing was reviewed. This is a HARD FAILURE, never a PASS: it leaves no `stats.json` in `<out>` — none is written, and a stale one an earlier run left in the same (slug-keyed) `--out` directory is deleted, along with that run's `checkpoint.json` + `raw/` so a corrected re-run cannot resume another range's cached answers — so the run cannot be recorded. Almost always the wrong checkout — the review was launched from the main tree (which sits on `master`) while the diff lives on a worktree branch. The error names the worktrees that DO carry commits ahead of `origin/master` and prints a ready-to-run `--repo` command for the first-ranked one (ranking is by commits-ahead only, so substitute your own path if that is not your branch). (The one legitimate empty case — every changed file is an excluded data artifact — stays exit 0 and says so.)
3. Present the result like a `/code-review` report: lead with the one-line summary from `summary.md` (files changed, candidates surfaced, findings kept), then list findings most-severe first with `file:line`, the verdict (`CONFIRMED` / `PLAUSIBLE` / `UNVERIFIED` — `UNVERIFIED` means both verification AND escalation failed on that group; it was kept rather than silently dropped, so treat it as worth a manual look), and the failure scenario. If `findings.json` is `[]`, say so plainly.
4. This command does NOT auto-record the land-gate review marker. The gate (`done-worktree` REVIEW_NEEDED → `record-review.mjs`) is command-agnostic — it keys on a recorded `Review: <VERDICT> @ <sha>` marker, not on which command produced it.
5. **Record the verdict, its provenance, AND the fan-out counts.** The runner writes `<out>/stats.json` in the `--review-stats` shape (`stats.finders` / `verifierAgents` / `escalated` → `f=`/`v=`/`adj=` in the marker). `findings.json` empty → clean:
   ```bash
   node scripts/record-review.mjs PASS --review-method gpt-review --review-stats <out>/stats.json
   ```
   `findings.json` non-empty → persist and disposition, same as `/sonnet-review` (see `.claude/commands/sonnet-review.md` step 5 for the full disposition flow — `--batch`, per-key `--fixed`/`--plan`/`--wontfix`). Pick the verdict by severity (`BUGS-FOUND` if any `CONFIRMED` correctness finding, else `NITS`):
   ```bash
   node scripts/record-review.mjs <NITS|BUGS-FOUND> --findings <out>/findings.json --review-method gpt-review --review-stats <out>/stats.json
   ```
   Then disposition every finding before landing (the `FINDINGS_OPEN` gate blocks otherwise):
   ```bash
   node scripts/record-review.mjs disposition <key…> --fixed   # or --plan <id> / --wontfix "<reason>"
   ```

## Fallback rule

If the runner exits 2 for a codex-transport failure (not found, not authenticated, or the first call couldn't even spawn), do not loop retrying it. Say so plainly and run `/sonnet-review high` instead for this review round. (A finder-failure exit 2 gets ONE same-`--out` resume first — see step 2.) Record whichever lane actually ran; never record `gpt-review` provenance for a review `/sonnet-review` produced, or vice versa.

## Subagent note

A dispatched subagent (thin-orchestrator lanes, `execModel` drains, `/orchestrate` / `/local-drain` workers) has NO Workflow tool, so it cannot run `/sonnet-review` or the built-in `/code-review` — but `/gpt-review` is a plain CLI, so a subagent CAN run the real fan-out itself (finders + verify + escalate), not just a single-agent substitute. Record `--review-method gpt-review` in that case — it is a legitimate, non-downgraded provenance from a subagent, unlike `substitute`. See your project's `CLAUDE.md` § Review calibration and `docs/coord/review.md` § The calibration ladder.
