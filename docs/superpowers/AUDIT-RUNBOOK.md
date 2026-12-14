# Audit-with-verification runbook

`/audit-with-verification <target>` runs a two-stage audit on a URL, feature spec, or code path: N parallel reviewer subagents produce structured findings; adversarial verifiers independently reproduce (or fail to reproduce) the claim using a real (non-headless) browser via Playwright MCP — for web targets — or Read/Grep/Bash for code-and-doc targets. Findings that cannot be reproduced are auto-discarded with a logged reason. Only verified findings reach the fix queue.

## When to invoke

- After major frontend changes, before merging to master
- For drift audits (FEATURES.md vs the code that's actually shipped)
- For competitor / our-own-site reviews (the production site end-to-end on a phone viewport)
- Before a release — full-site sweep on the production URL

Skip for small bug fixes or single-file reviews — the harness adds ~5 min wall-time and ~$0.30+ per run; below ~3 expected findings it's slower than a careful manual read.

## How to invoke

```
/audit-with-verification <target> [n=4] [categories=...] [model=sonnet] [verifier_model=sonnet] [dry_run=true]
```

Examples:

```
/audit-with-verification https://example.com/pricing/
/audit-with-verification FEATURES.md
/audit-with-verification src/components/
/audit-with-verification https://example.com/contact n=6 categories=a11y,perf
```

`dry_run=true` plans the dispatch (target classification, reviewer count, est. cost) without firing any subagents — use to sanity-check the call before paying.

## What it does

| Stage            | What                                                                                                                                                                                                                                                                                                                                                                                 | Cost                                          |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------- |
| 1 — Reviewers    | N parallel `Agent` dispatches (Sonnet, high effort). Each produces a JSON array of findings per `docs/superpowers/audit-harness/schemas/finding.schema.json`.                                                                                                                                                                                                                        | ~50–100k tokens / reviewer (see Cost section) |
| 1.5 — Pre-filter | Run `python3 -I docs/superpowers/audit-harness/tools/prefilter.py <reviewers-dir> <out-findings.jsonl>`. Schema-backed validation; truncate-and-tag titles over 200 characters. Drop vague expected verbs, or expected strings under 16 characters unless a comparison operator is followed by a number. Preserve input URL/path checks and dedupe; drops carry `pre_filter_reason`. | Free                                          |
| 2 — Verifiers    | One `Agent` per finding, or Sonnet packs for code/dir targets with more than ~20 survivors (see Cost & cadence). Web targets get Playwright MCP and load the URL fresh, non-headless, screenshot + DOM assertion. Code/doc targets get Read/Grep/Bash and re-read both sides of any drift claim. Verdicts: `verified` / `rejected` / `ambiguous`.                                    | ~25–40k tokens / finding (~$0.10–0.15)        |
| 3 — Report       | `docs/superpowers/audits/<run>/report.md` written from template. Verified = fix queue; rejected + ambiguous in appendix.                                                                                                                                                                                                                                                             | Free                                          |
| 4 — Commit       | `docs(audit): <target> — N verified of M raw`. Operator pushes if they want it shared.                                                                                                                                                                                                                                                                                               | Free                                          |

## Cost & cadence

> **Heads-up on prior numbers.** The original ~$0.50 / ~$2 estimates in earlier versions of this runbook were 8× too low. They assumed ~5k-token reviewers; in practice reviewers exhaust ~50–100k tokens because they Read+Grep the tree to verify claims. The numbers below reflect the 2026-05-17 features-md and live-site empirical runs.

**Code/doc drift audit** (feature-spec target, e.g. `FEATURES.md` — N=4, ~15–20 raw / ~10–15 surviving findings):

- ~700–900k tokens (Stage 1 ~400–500k, Stage 2 ~300–400k), **~$4–5 total**
- Wall time ~10–15 min
- Cost driver: reviewers Read+Grep across the whole repo. Per-reviewer ~100k tokens, per-verifier ~28k. R3 routinely produces zero unique findings on FEATURES.md targets — consider `n=3` for next FEATURES.md re-runs.

**Typical URL audit** (web target, N=4, ~10–15 raw findings, Playwright verifiers):

- Projected ~600–900k tokens, **~$3–5 total**
- Wall time ~10–20 min
- Cost driver: verifiers each load a real browser, screenshot, run DOM assertions. Per-verifier ~30–40k tokens. Lower reviewer token count vs code drift (less tree exploration) but added Playwright overhead.

**Full-site sweep** (N=6, ~30 raw findings across multiple routes):

- Projected ~1.5–2M tokens, **~$8–10 total**
- Wall time ~25–40 min
- Pilot one route first before committing to a full sweep.

**There is no stop-and-confirm cost gate — dispatches are pre-authorized.** The cost-flag rule this
runbook used to cite was cut from the Hobby `CLAUDE.md` on 2026-06-21, and stop-before-dispatch was
repealed outright on 2026-07-10; the current rule is that you never stop to ask before dispatching.
The cost table above is for YOUR sizing judgment before you type the command, not a gate the harness
enforces. Quote the projection in your own message if it is large — that is a courtesy, not a halt.

**Code/dir targets with more than ~20 survivors:** default to Sonnet packs of ~5 code findings each. Spawn in waves of at most ~6 `Agent` calls per message; re-dispatch any spawn that fails with `Lock file is already being held`. Each finding still gets its own independent verdict.

- [Systems-vs-content (2026-10-17)](audits/2026-10-17-systems-vs-content/): 20 packs of up to 5 findings, ~1.9M tokens, ~95k tokens and ~3 min per pack.
- [Code-duplication (2026-10-17)](audits/2026-10-17-code-duplication/): 18 packs of 5–7 findings, at most 6 spawns per message; 3 of 26 spawns hit the lock error and were re-dispatched.

> **Known remnant — operator-side command-file edits.** Unattended sessions must not edit `.claude/commands/audit-with-verification.md`. Apply these paste-ready replacements interactively:
>
> - Step 2: remove the above-$1 confirmation prompt. Dispatches are pre-authorized; cost estimates are for sizing, not a stop gate.
> - Step 4: replace the hand-written pre-filter rules with: Run `python3 -I docs/superpowers/audit-harness/tools/prefilter.py <reviewers-dir> <out-findings.jsonl>`; dispatch only rows without `pre_filter_reason`.
> - Steps 5–6: replace “one verifier per finding, batches of 4, ~3k tokens each” with: For code/dir targets with more than ~20 survivors, use Sonnet packs of ~5 findings, waves of at most ~6 `Agent` calls per message, and re-dispatch spawns failing with `Lock file is already being held`. Budget ~95k tokens and ~3 min per pack; return a separate verdict per finding. Other targets retain per-finding verification.

**Pilot-then-extrapolate.** First-run-of-its-kind targets get 1 reviewer first; the tokens-per-reviewer count anchors the projection for the remaining N-1.

## Output layout

```
docs/superpowers/audits/<YYYY-MM-DD>-<slug>/
├── run.json              # Target, N, models, started/finished, totals
├── reviewers/
│   └── <i>.json          # Raw per-reviewer findings (one file per reviewer)
├── findings.jsonl        # Survivors (F-001..F-NNN), then drops with reasons
├── verdicts.jsonl        # Per-finding verifier verdict + evidence
├── screenshots/          # Verifier-captured PNGs (web targets only)
└── report.md             # The thing humans read
```

`findings.jsonl` contains survivors first, then drop envelopes (no separate drops file). Only rows without `pre_filter_reason` go to Stage 2. The orchestrator adds `_reviewer` (numeric reviewer derived from filename), `reviewer_id` (original local ID on survivors), and `pre_filter_reason` (drop reason); these are output-only keys, never accepted from reviewers. Drop envelopes also contain `raw`, `source_file` and zero-based `record_index` for exact tracing, including non-object records. The CLI prints records seen, survivors, drops, counts by reason and discovered reviewer, and file-level failures. An unreadable/non-array reviewer file is reported separately and exits nonzero; it cannot be counted as individual records.

## Consuming the output

1. Open `report.md`. Verified findings are the fix queue, sorted by severity.
2. Convert each into a TodoWrite item, a plan, or a direct fix branch.
3. Skim rejected findings briefly. If a category is heavily rejected, the reviewer prompt may be miscalibrated for that category — tune `docs/superpowers/audit-harness/templates/reviewer-prompt.md` and re-run.
4. Triage ambiguous manually. Most common: cookie-consent gate couldn't be dismissed, or the claim was structurally untestable.
5. Commit changes via your usual workflow; the audit run itself was already committed by the slash command.

## False-positive rate — what the report actually measures

The "pruning rate" in the report header is the % of raw reviewer findings rejected or marked ambiguous by Stage 2. This is the structural-FP signal — it tells you how often a Stage-1 reviewer made a claim that didn't independently reproduce.

**Caveat for "compare against past audits":** prior audits (2026-04-26 FEATURES.md drift, prior live-site reviews) were prose, not structured findings. There is no labeled-finding corpus to compute a true historical FP rate against. The pruning rate from a fresh harness run is the best available proxy — use it to detect prompt drift over time, not to compare to pre-harness audits.

If you want a true before/after on a new target: run the harness twice on the same target — once with `verifier_model=null` (skips Stage 2, reports all raw findings as "verified" placeholder) and once with the normal verifier. The delta is the FP signal for that target on that day.

## Failure modes (carried over from per-template lessons)

| Mode                                                                                                                                                                                                                                                                                                                                                   | Mitigation                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reviewer fabricates a URL or selector                                                                                                                                                                                                                                                                                                                  | Verifier's first action is `browser_navigate`; failure → `ambiguous`. An agent-reported URL is a HYPOTHESIS until resolved and fetched — the lesson formerly keyed `inspector_agent_url_fabrication`, folded into the consolidated "URL verification cascade" by the 2026-06-12 memory triage (`output/reports/memory-triage_2026_06_12.md`); there is no such memory FILE to open. |
| Cookie consent ate the page                                                                                                                                                                                                                                                                                                                            | Verifier prompt mandates `Godkänn alla` dismissal; failure to dismiss → `ambiguous`. Dismiss by ACCESSIBLE BUTTON NAME, never by CSS class, and watch for the soft-404 (a Swedish 404 body served with HTTP 200) — the lesson formerly keyed `cookie_consent_blocks_render`, retired as a memory file by the same 2026-06-12 triage.                                                |
| Stage-1 surfaces 50 findings all in one category                                                                                                                                                                                                                                                                                                       | Likely prompt miscalibration. Look at `reviewers/<i>.json` to see if one reviewer drowned the run; tune the categories filter or reviewer prompt.                                                                                                                                                                                                                                   |
| Verifier ran headless instead of full browser                                                                                                                                                                                                                                                                                                          | The Playwright wait-discipline rule in your project's `CLAUDE.md` applies. Verifier prompt explicitly forbids headless + short waits. If you see this, the MCP server isn't honoring the prompt — file an issue and run a small repro.                                                                                                                                              |
| Sub-agent budget exceeded                                                                                                                                                                                                                                                                                                                              | Size the run BEFORE you invoke it, from the Cost section — nothing halts a dispatch (see § Cost & cadence). `dry_run=true` is the real pre-flight: it prices the dispatch without firing a single subagent.                                                                                                                                                                         |
| Verifier mislabels `verified` as `rejected` because the reviewer's framing was "overstated"                                                                                                                                                                                                                                                            | Verifier prompt was vague on the rubric. Tightened 2026-05-17: `rejected` now strictly means "the claim is false," not "the claim is real but the wording is wrong." If you see this regress, check `docs/superpowers/audit-harness/templates/verifier-code-prompt.md` step 4 (VERDICT RUBRIC) is intact.                                                                           |
| Verifier passes a "called unconditionally" finding without inspecting the called function                                                                                                                                                                                                                                                              | Verifier-code prompt step 2 ("Follow the call") mandates inspecting the called function's implementation, not just the call site. F-011 in the 2026-05-17 features-md run was a textbook case — `useSearchStream` had an in-hook `if (isAkut) return` that both reviewer and verifier missed.                                                                                       |
| Parallel Playwright verifiers share ONE browser instance — tabs get hijacked mid-check (2026-07-12 run: multiple verifiers observed their tab navigated away by siblings)                                                                                                                                                                              | Instruct verifiers to open a DEDICATED tab up front and assert `window.location.href` inside the SAME `browser_evaluate` call as each piece of evidence; or cap Playwright verifier parallelism at 4. Evidence not atomically tied to a URL check is suspect in any >4-parallel run.                                                                                                |
| Background reviewer/verifier subagents go idle WITHOUT delivering their JSON (2026-07-12 run: ~half needed a nudge)                                                                                                                                                                                                                                    | Make "SendMessage your result to main" the explicit final protocol step in the dispatch prompt, and budget orchestrator turns for one deliver-your-result nudge per silent idle notification.                                                                                                                                                                                       |
| `globalThis` (and any stashed page handle) does NOT persist between `browser_run_code_unsafe` calls — the dedicated-tab stash pattern silently reads `undefined` on the second call (2026-08-31 results-map run)                                                                                                                                       | Make every run_code call SELF-CONTAINED: create the dedicated page, act, measure, screenshot, and close it inside ONE call (`try/finally`); sequential self-contained calls are fine. Verified across 11 verifiers that run.                                                                                                                                                        |
| The main-checkout Stop hook auto-parks (stashes) any run folder the orchestrator leaves uncommitted on master between turns, and `main-checkout-clean-guard` refuses subagent writes into the repo (2026-10-17 code-duplication run: `run.json` + the mechanical scan vanished ~1 min after dispatch, so 6 of 8 reviewers audited without their hints) | Assemble the whole run in the session scratchpad (reviewers and verifiers write there too), commit the run folder ONCE at the end, in the same turn it is copied in. A `git stash show --include-untracked --stat` finds a parked run; recover with `git show stash@{N}^3:<path>` and drop it.                                                                                      |
| Reviewers exceed the title cap                                                                                                                                                                                                                                                                                                                         | The schema cap is 200 characters. `docs/superpowers/audit-harness/tools/prefilter.py` derives that cap, truncates over-cap string titles and tags `title-truncated-from-N-chars` before schema validation, rather than dropping solely for length. Malformed title/tags types still fail validation.                                                                                |

**Multi-page / multi-market sweeps (2026-09-02, 97 pages x 4 variants, 243 agents):** the shared-browser contention rows above are avoided entirely by giving every verifier a **fresh headless Chromium per call** through a small probe script instead of the Playwright MCP, and by pre-capturing a review pack (full-page + fold PNG per light/dark x desktop/mobile variant, plus a DOM-metrics JSON and innerText per page) so reviewers read files rather than drive a browser. 173 verifier chunks ran that way with one stall and zero tab hijacks. The scripts live with that run: `docs/superpowers/audits/2026-09-02-site-pages-all-markets/tools/` (`capture.mjs`, `probe.mjs`, `build-report.mjs`); the run's `SUMMARY.md` shows the reviewer-bundle / comparator / market-voice / per-page-verifier shape. Two calibration notes from that run: reviewers misread `h1Count` and dark-mode map-label colours from the pack (the bulk of the 36 rejections), and pages that render the results shell inherit widget findings from that screen, so classify by surface before counting.

## Tuning

- `N=2` for fast/cheap; `N=8` for high recall on critical targets (cost ~2× N=4).
- `categories=a11y,perf` to scope a focused audit.
- `model=opus` for higher recall (and ~3× cost) on complex targets — only when you've already exhausted N=8 Sonnet and need different judgment.
- Verifier model defaults to Sonnet — Opus is rarely worth it for verification (the work is mechanical: re-fetch, re-assert).

## Internals

`/audit-with-verification` is a thin pointer at `.claude/commands/audit-with-verification.md` (plan 8023 moved its procedure here, so changing the procedure never writes under `.claude/`). It runs § The procedure below and reads templates from `docs/superpowers/audit-harness/templates/`. The finding contract is `docs/superpowers/audit-harness/schemas/finding.schema.json`. See `docs/superpowers/audit-harness/README.md` for the design invariants (untrusted-reviewers, never-patch-the-claim, repro-check-as-contract).

## The procedure

The session that runs `/audit-with-verification` orchestrates this two-stage audit and follows it exactly. The finding schema is `docs/superpowers/audit-harness/schemas/finding.schema.json`; the prompts are in `docs/superpowers/audit-harness/templates/`. Read this runbook and the schema first if you have not in this conversation. `$ARGUMENTS` below means the arguments the command was given.

Argument shape: `<target> [n=4] [categories=...] [model=sonnet] [verifier_model=sonnet] [dry_run=true]`

### Step 1 — parse + classify target

Extract `<target>` (positional, required) and named flags. Classify target type:

| Detection                                                             | Target type                                                     | Verifier template         |
| --------------------------------------------------------------------- | --------------------------------------------------------------- | ------------------------- |
| Starts with `http://` or `https://`                                   | `url`                                                           | `verifier-web-prompt.md`  |
| Ends with `.md` and contains `FEATURES`/`features` (case-insensitive) | `feature-spec`                                                  | `verifier-code-prompt.md` |
| Path exists and is a file                                             | `code`                                                          | `verifier-code-prompt.md` |
| Path exists and is a directory                                        | `dir`                                                           | `verifier-code-prompt.md` |
| None of the above                                                     | abort with one-line error: "target type unrecognised: <target>" |

Default categories per target type:

- `url` → `a11y,perf,copy,ux,seo`
- `feature-spec` → `drift`
- `code` / `dir` → `security,type-safety,dead-code,drift`

Default `n=4`, `model=sonnet`, `verifier_model=sonnet`.

Compute the run slug: `<YYYY-MM-DD>-<short-target-slug>` (lowercase, ASCII, kebab; e.g., `2026-05-17-example-com-contact`, `2026-05-17-features-md`). Create `docs/superpowers/audits/<run-slug>/` and `docs/superpowers/audits/<run-slug>/reviewers/` and `docs/superpowers/audits/<run-slug>/screenshots/`.

Write `docs/superpowers/audits/<run-slug>/run.json` with the metadata.

### Step 2 — cost flag

Quote the cost in ONE line before dispatch whenever a run fans out to more than 3 parallel subagents or more than 50 work units:

> "Dispatching N=4 Sonnet reviewers on <target>. Est. ~20k tokens, ~$0.20. Stage 2 (~12 verifiers) flagged separately after Stage 1 returns."

If `dry_run=true`: stop here. Print the plan (target type, N, categories, models, run path) and exit without dispatching.

If the user has not pre-approved this run and the projected total exceeds $1, ask one short confirmation question before dispatching. Otherwise proceed.

### Step 3 — dispatch parallel reviewers

Read `docs/superpowers/audit-harness/templates/reviewer-prompt.md`. For each `i` in `1..N`, substitute `{{TARGET}}`, `{{TARGET_TYPE}}`, `{{CATEGORIES}}`, `{{REVIEWER_INDEX}}`, `{{N_REVIEWERS}}`.

Send a **single message with N parallel `Agent` tool calls** (parallelism is critical — N sequential calls multiplies wall time):

- `subagent_type: builder` (the helper without the publishing tools, the Artifact and Claude Docs families). Where the Agent tool does not list `builder`, start a fresh session in the repo so its helper definitions load, or use another listed type you have checked excludes both families and holds the tools a reviewer needs, with the same model (never `Explore` or `Plan`, which keep the Claude Docs tools); `general-purpose` only in a project without helper definitions whose own session's tool list shows neither family. Never leave the type out. Otherwise the audit does not run
- `model: sonnet` (or as overridden)
- `description: "Audit reviewer <i> of <N> on <target>"`
- `prompt`: the substituted template

Collect each reviewer's response. Each MUST be a JSON array per the schema. Write `docs/superpowers/audits/<run-slug>/reviewers/<i>.json` for each.

If a reviewer returns invalid JSON or an empty array, log it in `run.json` under `reviewer_failures` and continue. Do not retry — N>=2 gives redundancy.

### Step 4 — collect, pre-filter, dedupe

Concatenate all reviewer arrays. For each finding:

1. **Validate** against `docs/superpowers/audit-harness/schemas/finding.schema.json`. Invalid → drop with `pre_filter_reason: "schema-invalid: <detail>"`.
2. **Repro_check coherence check.** Drop if any apply:
   - `repro_check.expected` is shorter than 16 chars
   - `repro_check.expected` is a vague verb without a property ("looks broken", "is missing", "should work")
   - `repro_check.input` is empty
   - For `playwright_*` types: `input` doesn't look like a URL
   - For `file_*` types: `input` doesn't look like a path
     Log dropped findings with `pre_filter_reason`.
3. **Dedupe** by `(category, title-normalised, repro_check.input)` triple. Keep the first occurrence; record dropped duplicates with `pre_filter_reason: "duplicate-of: <F-id>"`.
4. **Assign global IDs** `F-001..F-NNN` to the survivors.

Write all (survivors + dropped) to `docs/superpowers/audits/<run-slug>/findings.jsonl`. Each line is one finding; dropped ones carry `pre_filter_reason`.

### Step 5 — cost flag for Stage 2

Count survivors. Quote one line:

> "Stage 1: M raw findings, P pre-filtered, K survivors. Dispatching K verifier agents (~3k tokens each, ~$0.03 each, total ~$<K\*0.03>). Wall ~5 min in batches of 4 parallel."

If K=0, skip to Step 7 with empty verdicts.

### Step 6 — dispatch verifiers (batched 4-parallel)

Pick the verifier template based on `repro_check.type`:

- `playwright_*` → `docs/superpowers/audit-harness/templates/verifier-web-prompt.md`
- `file_*` / `command` → `docs/superpowers/audit-harness/templates/verifier-code-prompt.md`

For each finding, substitute `{{FINDING_JSON}}` (the full finding JSON) and `{{RUN_DIR}}` (e.g., `docs/superpowers/audits/<run-slug>`).

Dispatch in batches of 4 parallel `Agent` calls. Every verifier is a `builder` (`subagent_type: builder`): it keeps the session's browser connectors as deferred tools, so web verifiers reach Playwright, and it carries no publishing tool of either family. Code verifiers use the same type. Model: as configured.

For each verifier, expect a single JSON object response. Append to `docs/superpowers/audits/<run-slug>/verdicts.jsonl`. If the verifier returns invalid JSON or errors, record a synthetic verdict `{finding_id: <id>, verdict: "ambiguous", reason: "verifier failed to return parseable verdict: <error>"}`.

### Step 7 — write the report

Read `docs/superpowers/audit-harness/templates/report.md.template`. Substitute all `{{...}}` placeholders:

- Run metadata from `run.json`
- Counts: `N_VERIFIED`, `N_REJECTED`, `N_AMBIGUOUS`, `N_PRE_FILTERED`
- `PRUNE_PCT` = round(100 \* (rejected + ambiguous) / (verified + rejected + ambiguous))
- For each tier, expand the `_FINDINGS_TABLE` placeholder into the per-finding markdown described in the template comment blocks (one section per finding)

Write to `docs/superpowers/audits/<run-slug>/report.md`.

### Step 8 — commit + surface

Stage `docs/superpowers/audits/<run-slug>/` and commit:

```
docs(audit): <target> — <N_VERIFIED> verified of <N_TOTAL> raw findings
```

Body: one-line summary per tier (verified count by severity, rejected count, ambiguous count, pre-filtered count, wall time, cost).

Do **not** push automatically — operator decides if the audit run goes to origin. Surface the local commit SHA + the report path. Headline counts: verified by severity + total cost + wall time.

### Rules

- **Read-only on the harness itself.** Do not edit `docs/superpowers/audit-harness/` files mid-run. Tune between runs.
- **Verifier never patches the claim.** If a verifier returns `verified` but its evidence cites a _different_ selector than the reviewer's claim, flag as `ambiguous` in the report (the verifier may have laundered reviewer error).
- **No retries on Stage-1 failures.** N>=2 provides redundancy; retrying invites prompt-engineering loops.
- **Cost flag is non-negotiable.** Even when the operator has pre-approved a run, surface the cost line — it's the audit trail.
- **One run per slash invocation.** If the user wants two targets, two invocations.
