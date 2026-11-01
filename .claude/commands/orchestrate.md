---
description: "Run the autonomous LLM-orchestrator — an Opus brain that drains the ready/-plan queue within the 5-hour usage window, draining ONE Claude pool (`queue-drain --lane claude`; the old `--lane fable`/`--lane sonnet` are aliases, plan 4551). Per pick it reads the dispatch verdict (whole-plan-worker: hand the plan to one Sonnet worker; orchestrator-held: work inline or dispatch helpers under the Claude-lane doctrine) and records its inline-vs-dispatch choice in the run notes. It verifies worker diffs through gates, fix-now-triages findings (plan 2531), lands via the deterministic spine (NEVER deploying), and parks un-decidable forks. execModel: sol (plan 3341, drain-claimable since plan 3461) is unchanged: claimed lane-agnostically and executed by THIS session under the same doctrine, with codex exec dispatches standing in for Sonnet subagents. Window-paced, never-blocks. Budget from scripts/orchestrator-budget.mjs; journal at .scratch/orchestrator-state.json. Runbook: docs/coord/orchestrator-loop.md."
---

# /orchestrate

**Read `docs/coord/orchestrator-loop.md` now and follow it exactly.** That file is the
complete runbook — operating contract, bootstrap, the loop, parking, window-stop, guardrails,
validation modes. This command file is a pointer stub and carries no doctrine of its own.

User invocation: `$ARGUMENTS` — pass it straight into the runbook's argument slot (a budget
override like `--dispatch-ceiling 70`, or a space-separated plan-id allowlist).

> Why the split (plan 2694): an unattended cloud drain freezes on an unanswerable `safetyCheck`
> ask when it writes under `.claude/**`, and `scripts/stamp-cloud-exec.mjs` refuses a
> `cloudExec: true` stamp on any plan whose body names a `.claude/` path. Keeping the doctrine in
> `docs/coord/` means future orchestration plans stay cloud-drainable. Add doctrine THERE,
> never back into this stub.
