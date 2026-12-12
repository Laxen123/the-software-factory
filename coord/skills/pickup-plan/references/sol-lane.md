# Sol lane

Read this when the plan is stamped `execModel: sol`, in a drain or an interactive session.

The stamp governs whether it came from the default or an explicit choice. Read the current default
with `node scripts/exec-model-default.mjs` when you need to inspect the toggle. It does not reroute
an already-stamped plan.

Apply the [thin orchestrator doctrine](../../batch-train/references/thin-orchestrator.md) with the
worker substitution from step 8.7. The orchestrator applies the mode test, delegates bulk reads
and edits, verifies through the gates and records decisions in the plan body as they happen.
Cloud workers use the Sol launcher specified in the thin orchestrator doctrine's Rules section.

[Executor lanes and model allocation](../../../../docs/coord/plan-lanes.md#executor-lanes-and-model-allocation)
owns review routing and the repeated-finding rule, including when to switch to the Claude lane,
what to record and what context the next worker needs. Follow the project's normal review lane.
