# The Astra reviewer in a Claude spec pass

Use this when the pass runs with `astra` ([who reviews](../SKILL.md#before-step-1-relate-the-plans-then-give-each-plan-its-own-helper-plan-6486)). The Claude session keeps every other job: locks, relations, operator questions, reconciling, all writes, stamps and routes.

1. **Brief.** One file per plan under `.scratch/`. Use the skill's helper brief with its Native Codex changes, keep the goal, `Plan:` and `Lock:` lines, forbid it to start helpers, and leave out the thread id and agent path it would return: you read the thread id from the log. Name only this plan in the goal and `Plan:` lines. Astra cannot fetch, so save the plan body (`plan-store-ref.mjs read <id> --raw`), the bodies of its relatives and the `epics-view` output it needs as files too, and name them in the brief.
2. **Start.** Renew the locks first: the lock guard does not see this start. Then run one command per plan, side by side, at most four at a time:

   ```bash
   node scripts/sol-run.mjs --model gpt-6.3-astra --effort xhigh --sandbox read-only --cwd <checkout> --prompt-file <brief> --log <log>
   ```

   A cloud session with full internet access uses `node scripts/sol-run.mjs --cloud --model gpt-6.3-astra --effort xhigh` with the same last three options and no `--sandbox`. That run can write, so check afterwards that it changed no file. A `trusted` cloud environment cannot reach Codex. The scheduled spec sweep runs in one, so it uses Opus whatever the switch says. Wait for every run before the turn ends.

3. **Collect.** In the log, `thread.started` holds the thread id and the last `agent_message` holds the review. Write the proposed body yourself.
4. **Stamp** with the usual [stamp command](verdict.md#tool-order), `--spec-review <sha>` included, plus `--provenance "gpt-6.3-astra/xhigh" --codex-run <thread id>` and no `--cost-agent`. If you set `CODEX_ACCOUNT` for the start, set it for the stamp too. The stamp checks the model, the effort, the clean finish and that the brief named this plan.
5. **If Astra cannot start or finish**, review that plan with the Opus helper instead, stamp it as Opus and say so in the report. If the stamp refuses the review's identity, do the same.

To change the default, edit `reviewer`, `since` and `ruling` in `scripts/spec-review-default.json` when the operator asks and publish that file with `node scripts/push-master.mjs`. <!-- dangling-ok: the switch is project config -->
