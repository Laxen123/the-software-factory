# Session entry

Read this when a pickup is ready to land or pause and needs its session record updated.

Update the claim-created session entry in MAIN in place. In the project this is the session's own
`docs/handoff/sessions/YYYY-MM-DD-session-<N>.md`. A legacy project may keep the same entry in
`handoff.md`; follow its handbook for publishing. Keep the filename and the first Status field on
one line led by the state emoji because the session index reads them.

- **Status**. Ready for land, or ⏸ PAUSED with a Resume condition. The land seals ✅ COMPLETED.
- **Finished**. Record the time as YYYY-MM-DD HH:MM.
- **What shipped**. Concrete bullets with commits, seed deltas, services deployed or metric changes as applicable.
- `## What's left`. If partial, say what remains and why.
- `## Carry-forward`. Numbered list of follow-ups. Each one carries `→ open new plan: <title>` or
  says where it went.
- **Files touched**. Code block of changed paths.

Write `## What's left` and `## Carry-forward` as headings. A bold line such as `**Carry-forward**`
is not a heading, and the land does not read the list under it.

From MAIN publish only this session's explicit path through the coordination tool:

```bash
node scripts/coord-edit.mjs --paths docs/handoff/sessions/YYYY-MM-DD-session-<N>.md --message "handoff: <plan-slug> — <one-line summary>"
```

For a pause, run `node scripts/board.mjs set-state <slug> PAUSED` to record the claim event and
refresh the row's tip, last-touched and resume condition with
`node scripts/board.mjs update <slug> --tip <sha> --touched "<date>" --resume "<condition>"`. For completion
continue to step 11. MAIN is a detached mirror. Use the coordination writer to publish these
changes and leave other sessions' files alone.
