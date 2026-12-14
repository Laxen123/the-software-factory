# Helper pickup

Read this when an Opus orchestrator is delegating the mechanical pickup through the worktree cut.

The orchestrator runs FIRST ACTION before dispatch. If the ID is unknown, identify it first.
Use a Sonnet writing helper at Medium effort. Pin the model explicitly. Use the `builder` agent type
(`subagent_type: "builder"`). Where the Agent tool does not list `builder`, start a fresh session in the repo so its helper definitions load, or dispatch another listed type you have checked excludes both publishing families (`mcp__claude-artifacts__*` and `mcp__claude_ai_Claude_Docs__*`) and holds the tools this job needs, with the same model pin; never `Explore` or `Plan`, which keep the Claude Docs tools; `general-purpose` only in a project without helper definitions whose own session's tool list shows neither family (a helper inherits its parent's connectors, and a plain headless `claude -p` session holds the Claude Docs tools). Never leave the type out: that starts the unrestricted default helper. Otherwise run the pickup inline.
Keep short plans (roughly fewer than 15 turns) inline.
A Sonnet or Haiku orchestrator runs pickup inline.

Give the helper the plan name or ID, host, and any known session number. Use this brief:

> Think at medium effort. Read the pickup-plan skill. Identify the plan, derive its slug, acquire
> the claim with the banner's seed-write flag, then cut the worktree and publish the empty branch.
> Stop after step 6. Return JSON with slug, branch, worktree_path, plan_path and claim_sha.
> Surface a claim refusal and stop without cutting. Leave the chat rename to the orchestrator.

The orchestrator uses the returned absolute path at step 7 and checks the rename at step 7.5.
Follow the runtime's identity rules for the bounded helper and verify ownership before editing.
