# Cloud verdict recipe

Read the current [cloudExec stamping rubric](../../../../docs/runbooks/cloud-drain-autonomy.md#cloudexec-stamping-rubric-operator-ratified-2026-07-14--the-single-source-prompts-point-here) during the pass. It owns the numbered reasons, browser split and environment ladder. <!-- dangling-ok: the kit does not ship docs/runbooks -->

Default to `cloudExec: true`. Judge the work rather than prose mentions. When uncertain, choose the most capable plausible rung. Browser work chooses an environment (WebKit first). Seed writes, a `claude -p` fan-out or spreading account use, and lack of prior cloud proof do not justify false by themselves. A real local credential or input dependency can.

- For false, cite concrete evidence in `--reason` and the numbered list in `--rubric`. Reason 6 is split into `6-yes` and `6-account`. When the only reason is operator approval, use exactly `--rubric 6-yes`. With no blocker, route directly with `--move waiting-operator --blocked-by "[axis: hold] waits for the operator's yes: <what>" --unblock decision`. With an open
  blocker, the land parks it for that yes. An in-ceiling large run whose run-roster card can carry its approval stays true and stops at the card.
- The declared `.claude/**` file surface is false except the workflows-only exception whose execution notes route those edits through `node scripts/apply-workflow-file.mjs`. Hooks, settings and commands stay excluded. A tracked path alone does not establish unattended write capability. <!-- dangling-ok: apply-workflow-file is a project script -->
- If the mostly headless work has a local tail, split it into a close-out follow-up and stamp the headless work true. Before a browser-read false on reason 1 or 2, apply the owner's D6 split-capture test. A plan that passes becomes a local capture plus cloud finish.
- Run `node scripts/feature-recipes.mjs --files <paths>` on the declared files. If a recipe selects a path, the live check needs a real browser. A true stamp requires at least the tool's `webkit` rank, including accepted `full` and `browser` values. The stamp checks supplied or stored `cloudEnv` and names any selecting file it refuses. <!-- dangling-ok: feature recipes are project scripts -->

The main session stamps at verdict time for ready and waiting routes alike. A later promotion writes no cloud verdict. An absent stamp stays outside cloud selection. For the command and waivers see [applying the verdict](verdict.md).
