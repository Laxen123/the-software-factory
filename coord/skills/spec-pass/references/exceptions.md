# Unusual spec passes

## Legacy review-debt

Select by basename only: `<id>-Infra-review-debt-of-<parent>-<patch-id>-r<N>.md`. Release the lock at the re-check when taking this path outside steps 1 to 6. Give the plan no helper. Do NOT stamp or route them to `ready/` or `waiting-blocked/`. Use the project's [severity floor and debt ledgers](../../../../docs/runbooks/plans-disposition.md). <!-- dangling-ok: the kit does not ship docs/runbooks -->

Review each row and close the plan in the same pass unless a land-blocking or data-corrupting row still needs this plan.

- Verify the row as in step 1, on `origin/master` if the parent landed, otherwise on the parent's pushed branch. Already fixed rows close with the commit named.
- If the parent is still open, append a numbered task to it with `node scripts/edit-plan.mjs <parent> --body …`. Name the record key the task closes. This work shares its worktree and land.
- A row that blocks lands or corrupts data needs a plan. Fold it into an open sibling on the same files when possible. Otherwise strip sub-floor rows and stamp and route this plan through steps 1 to 6. A debt plan of a debt plan never keeps a plan; its rows go into its still-open parent or the ledger.
- For each other row add one line at the top of Entries in `docs/handoff/infra-debt.md` (newest first). Follow its header's date, tag and slug format. Include the failed fix-now clause (usually (b), parent landed), parent, round and finding key. <!-- dangling-ok: the kit does not ship project debt ledgers -->

Archive with `node scripts/move-plan.mjs <id> archive --not-built --archive-note "folded <date> (spec-pass): <where each row went, by key>"`. When every row went into one open plan, use `--folded-into <parent>` in place of `--not-built`.
Archive satisfies the land's dangling-plan check and keeps the finding's plan disposition valid. Report each folded plan and its row count and destinations by key. The cloud envelope names this path as its exception to the routine's no-close limit.

## Apply an escalation

Apply the [escalation table](helper.md#escalation). For a genuinely unphrased question, append its underlying question as a patch to `docs/superpowers/plans/FOG.md` under “Not yet specified” via coord-edit, then `node scripts/move-plan.mjs <id> archive --not-built --archive-note "demoted to fog, see FOG.md"`. Leave decomposition to the board pass's fog sweep. <!-- dangling-ok: the kit does not ship the project fog ledger -->
