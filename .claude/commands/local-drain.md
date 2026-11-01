---
description: "Run the autonomous LLM-orchestrator restricted to LOCALLY-EXECUTABLE plans, one Claude pool (`queue-drain --lane claude`; the old `--lane fable`/`--lane sonnet` are aliases, plan 4551). THIS session (heavy-model, Fable/Opus) orchestrates every pick under the Claude-lane doctrine: it reads the pick's dispatch verdict (whole-plan-worker: hand the plan to one Sonnet worker; orchestrator-held: work inline or dispatch helpers) and records its inline-vs-dispatch choice in the run notes. execModel: sol (plan 3341, drain-claimable since plan 3461) is unchanged: admitted under the same run and executed the same way, with codex exec dispatches standing in for Sonnet subagents. Every plan stamped `cloudExec: true` is excluded in the dispatched lanes, left for the scheduled cloud drains. Identical loop, pacer, journal, and guardrails to /orchestrate. Runbook: docs/coord/local-drain-loop.md."
---

# /local-drain

**Read `docs/coord/local-drain-loop.md` now and follow it exactly.** That file is the complete
runbook — the local-only filter over the one Claude pool (`sol`, drain-claimable since plan 3461, is
admitted lane-agnostically), the per-pick dispatch-verdict execution path (inline or helpers
for Claude-lane and sol picks), the batch-train path, and the boundary notes. It in turn sends you to
`docs/coord/orchestrator-loop.md` for everything it does not override. This command file is a
pointer stub and carries no doctrine of its own.

User invocation: `$ARGUMENTS` — pass it straight into the runbook's argument slot (a budget
override like `--dispatch-ceiling 70`, or a plan-id allowlist that INTERSECTS with the local-only
filter, never widens it).

> Why the split (plan 2694): an unattended cloud drain freezes on an unanswerable `safetyCheck`
> ask when it writes under `.claude/**`, and `scripts/stamp-cloud-exec.mjs` refuses a
> `cloudExec: true` stamp on any plan whose body names a `.claude/` path. Keeping the doctrine in
> `docs/coord/` means future orchestration plans stay cloud-drainable. Add doctrine THERE,
> never back into this stub.
