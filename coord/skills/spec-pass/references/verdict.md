# Applying the verdict

## Prepare the body

Run the epic-key step first. Keep legal keys and fill missing ones in the body edit, or use `node scripts/edit-plan.mjs <id> --set <key>=<value>` when no body edit is needed.

If the stamp refuses a missing or incomplete `## Spec-pass verdict`, write the verdict BEFORE stamping, in the edit-plan step.
Run `node scripts/plan-store-ref.mjs read <id> --raw > <file>` and record the `baseSha` it prints on stderr. Author from exactly those raw bytes.
Write with `node scripts/edit-plan.mjs <id> --body <file> --base-sha <baseSha>`. Do NOT put `stage`/`specReview`/`execModel` in this frontmatter. Then rerun the stamp.

Commit the body with its verdict, rulings, notes and tasks while the stub is still a stub. Use [the raw read and base-SHA procedure](helper.md#edit-and-return) for every body write. Keep stamp-owned keys out. Verify the H1, both banners and Status line before writing. Stamps validate banners before writing and can complete a STUB-leading Status token. Follow a refusal's repair instructions with the owning tools.

Re-read the summary against the actual body, again after operator rulings, and re-read the lane toggle. If the proposed evidence differs, apply `node scripts/stamp-evidence.mjs <id> <value>` before the routing stamp. Both ready entry paths apply the evidence floor. The evidence stamp refuses in-progress plans.

`bulkShaped: true` is optional alongside the verdict, only on Claude-lane work shaped as N independent items (batch, sweep, per-record, drain-the-queue). Write true or leave it absent, with no false, counts or backfill. A mint can set it when known. The zero-dispatch tripwire uses the key, falling back to the keyword heuristic when absent.

## Provenance

Use the SHA verified by the pass. The stamp writes `stage: specced`, `specReview`, `specReviewBy` and `execModel` and completes the Status prose. A lane stamp lives in frontmatter and never renames the file or branch. New filenames omit lane markers. Existing markers can stay. Use ready-plans for the lane view. Leave archived plans' stamps alone.

- **Claude helper:** set `--provenance "<resolved-model>/xhigh"` with the `claude-` prefix stripped and `--cost-agent <agentId>`. Check `message.model` in the helper's transcript for the model the Opus pin actually resolved to. Cost comes from that helper, not the main session.
- **Native Codex:** the orchestrator uses `--provenance "<actual-model>/<actual-effort>" --codex-child <thread id> --codex-agent-path <path>` for the one plan helper's completed review, as in the [Codex runtime](../../codex-runtime.md#spec-pass-helpers). The default example is `--provenance "gpt-6.3-astra/xhigh"`. Use the same reviewer's identity and own usage after any research or relay. Use no `--cost-agent`. An incomplete review or unverifiable reviewer identity leaves a stub.
- **Astra from Claude:** `--provenance "gpt-6.3-astra/xhigh" --codex-run <thread id>`, as in [the Astra reviewer](astra.md). Use no `--cost-agent`.
- **Claude inline:** self-report this session's model and effort (`low|medium|high|xhigh|max`). Look up `effortLevel` in `$CLAUDE_CONFIG_DIR/settings.json` before stamping. For a possible mid-session override, ask the operator who sees the statusline. Omit the flag only if the lookup genuinely fails or the effort remains uncertain. The cloud sweep uses its own
  [role lookup](../../../../docs/runbooks/cloud-routines/spec-sweep.md#what-you-run). <!-- dangling-ok: the kit does not ship docs/runbooks -->

An omitted provenance stamps `undeclared` with a warning on a bare review stamp. Combined move to ready refuses it before writing, and claim/drain reject the undeclared result. The tool refuses provenance with `--spec-review exempt-mechanical`.

## Tool order

After the body and evidence writes, renew the spec locks as in [Renew and release](locks.md#renew-and-release). Use the combined form as the default, adding the applicable provenance and cost flags above and `--lock-run <run>` for a run other than the session ID. In this shell template, lines ending with a backslash continue the command.

```bash
node scripts/stamp-exec-model.mjs <id> <lane> --spec-review <sha> --provenance "<model>/<effort>" \
  --cloud-exec <true|false> [--env <cloudEnv>] [--reason "..."] [--rubric <list>] \
  [--claude-dir-ok "<why>"] [--husky-ok "<why>"] \
  --move ready|<waiting-state> [--blocked-by "..."] [--unblock <manual|decision>]
```

This applies the stamp and move in one commit and judges the projected body against the same shared gate that `move-plan.mjs` uses to move into `ready/`, including a stub leaving a waiting lane. Waivers apply only to true cloud stamps. A scanner can hit a prose mention of `.claude/` or `.husky/`; use the appropriate reasoned waiver for a mention-only hit.

Use the separate tools when the combined form lacks an option such as `--repos` or a needed move target:

1. `node scripts/stamp-cloud-exec.mjs <id> ...` while still a stub, regardless of the destination. It refuses `in-progress/` and archive. Use the same cloud-path waivers for mention-only hits.
2. `node scripts/stamp-exec-model.mjs <id> <claude|sol> --spec-review <sha> --provenance "<model>/<effort>"` with the relevant cost and lock arguments.
3. Immediately run `node scripts/move-plan.mjs <id> ready|<waiting-state> [--blocked-by "..."]` with the needed lane arguments. A specced plan may rest in pending only between those commands.

For stacked violations, the gate permits an ordinary write that strictly reduces the violation set. Clear them one at a time with the owning tools, following the project's [stacked violations procedure](../../../../docs/runbooks/plans-lanes.md#stacked-violations-are-not-a-deadlock). <!-- dangling-ok: the kit does not ship docs/runbooks -->
