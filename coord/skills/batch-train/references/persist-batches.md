# Persist batches — the one procedure for saving an execution-batch result

**Canonical source for saving batches.** Referenced (not restated) from: `board-pass` (Phase 1 batch
sweep) and `spec-pass` (routing-time batch step, every pass that readies a plan). Edit this file when
the persist mechanics change — don't let a second copy grow in a second skill. The TEST for whether
plans belong in a batch is not here: it is `share-a-land.md` (same folder). This file only says how
to SAVE the answer.

## The roster is persisted, not report-only

Since plan 1467 each batch is a FOLDER `docs/superpowers/batches/<slug>/batch.md` (the project; frontmatter
`slug` / `lane` / `members` / `gate` / `status: proposed|claimed|landed`; body = theme + banner
reasons), edited via `coord-edit.mjs`, which `batch-train` step 1 consumes.

## Reconcile against the existing folders

RECONCILE the folders against the fresh sweep:

- Add a `proposed` folder per new batch.
- Update the frontmatter of a batch whose members changed folder/eligibility since the last pass.
- NEVER create a second folder for a group an existing `proposed` folder already covers.
- Add a member to an existing `proposed` folder only when share-a-land still passes for the ENLARGED
  group (2-5 members, either or both canonical executor lanes, homogeneous mutex class — the criterion in `share-a-land.md`).
- **Keep `gate` fields OBJECTIVE-only** ("plan X lands", a date) or `null` — never a
  subjective/approval marker in the gate field: an autonomous drain reads `gate: null` as runnable
  and anything else as not, so a stale marker leaves a runnable batch drain-invisible (the
  2026-07-13 pipeline-internals overnight miss).
- Let a claimed/landed batch keep its folder (its `status` reflects that; claim-plan stamps
  `claimed`, done-worktree moves it to `archive/<slug>/`).
- Keep the `README.md` "Not batched (ready/ singles), with reasons" section honest: every `ready/`
  plan that is not a member of a `proposed`/`claimed` folder gets a line there with a written reason
  (no partner, size, lane, `loop: hitl`, land-only adopt, and so on), and a line whose plan has since
  turned over (claimed, landed, batched) is removed or corrected in the same edit.

## Batch composition is AUTO-APPROVED at proposal

Standing operator directive 2026-07-14 — every per-batch "go" before it had been a rubber-stamp
turn. Persist each new folder already runnable: `gate` objective-only or `null`, body line
"AUTO-APPROVED per standing operator directive 2026-07-14 — runnable at claim; operator veto via the report".

## Report line and veto

The pass report lists every batch it created or changed — members, lane (always Claude), per-member `execModel`,
banner reasons — so the operator can VETO or amend in their reply. On a veto, dissolve/amend the
folder, exactly like any other Phase-2 item. The persisting pass never runs the train (a batch
executes via a separate `batch-train` invocation or the drain); maintaining the batch folders is
pre-authorized, like stamps.
