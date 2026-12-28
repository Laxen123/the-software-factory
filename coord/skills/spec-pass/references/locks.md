# Spec-pass locks

The `drafts` list names plans still being discussed in `drafts/`. Never review or fold them, even on exit 4. A draft-only request exits 3. If the store read failed, verify the lane before starting. Settle technical questions in the pass, never by moving a plan to drafts.

## Read acquire results

Take the per-plan lock before reading a body or dispatching, including when doing the work inline or without the dispatch guard. It prevents duplicated review. The dispatch guard and spec-review stamp refuse a plan held by a different live run.

- Exit 0: check only the IDs in `taken` or `reacquired`. Report `heldByOthers` and the count of `deferred` left for the next pass.
- Exit 2: correct the per-plan command shape the tool prints.
- Exit 3: check nothing. Report the deferred count or holders when present. A `--pending` answer also gives `holds`, the run's live plan locks without upkeep. With a non-empty `deferred` and `holds` 0, other passes took every pick, although the command already picked again up to its round limit: run the same command once more, and only once, then report the picks as lost. A `holds` above 0 does not by itself mean a full set. With `--plans`, a non-empty `deferred` and an empty `heldByOthers` mean the run already holds a full set (spec-pass step 5).
- Exit 4: report that locking is unavailable and proceed unlocked where allowed. A plan in `taken`, `reacquired` or `rollbackFailed` still uses `Lock: run=<run>`. Leave plans in `lost` or `heldByOthers` to their holders and report them. Use `Lock: unlocked` only for plans absent from all outcome lists, including `deferred` and `drafts`.

Re-run acquire with the same run if its answer was hidden or lost. It is idempotent. Never wait for another pass or assume an unseen result means a sibling holds the lock. Read the other pass's verdict from `origin/master` when it appears and re-challenge only on concrete grounds such as a wrong file, shipped task or weakened decision.

## Renew and release

Renew before dispatch and each stamp with `node scripts/spec-sweep-lock.mjs renew --run <run>`. If the foreground round may outlast the lease, choose `--ttl-minutes <n>` based on the lock's Git history. Release and reacquire leaves a gap; use renew to extend. A holder's TTL (default 90 minutes) governs staleness. The tool takes a stale lock by CAS and rechecks if it loses.

Read `renewed` and `lost`. Leave lost IDs as stubs and report them. On renewal exit 3, reacquire the remaining IDs with the same run once. Leave and report IDs now held elsewhere. Skip renewal after acquire exit 4 unless the run still holds a plan.

Release skipped plans as soon as the re-check identifies them. Release each checked plan after its last write, including stamp and route. Use `node scripts/spec-sweep-lock.mjs release --run <run> --plans <ids>`, then end with `release --run <run>` for anything remaining.
