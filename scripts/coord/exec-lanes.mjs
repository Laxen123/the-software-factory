// scripts/coord/exec-lanes.mjs — THE executor-lane table (plan 5364 Finding 1; moved here from
// claim-plan-lib.mjs, which re-exports it so every existing importer keeps working).
//
// A DEPENDENCY-FREE LEAF: it imports nothing (its allowed set is `./claude-lane-dispatch.mjs`,
// itself import-free, and `node:` builtins; today it needs neither). That is what lets exec-model-default-lib.mjs (KNOWN_EXEC_LANES) and
// plan-lane-segments.mjs (MARKERS) derive their lane list from this table without dragging
// claim-plan-lib's coord-config / build-index-lib / board-write-gate graph into every plan write
// — plan 5364 thereby reverses plan 4551 D2's placement, which kept the lane list a local
// literal in exec-model-default-lib for exactly that import-graph reason.
//
// No module outside this file compares an executor lane NAME to decide behaviour: every such
// site reads a field below (`dispatchVerdict`, `claimNotice`, `generatedRoutineBody`,
// `bulkTripwire`, plus the older flags).

// The lanes a plan's `execModel:` frontmatter can name, and everything downstream code
// needs to know about each one (plan 3341) — an icon (a board/drain-view display glyph),
// a drain-claim title label, and the executor-shape flags a caller branches on instead of
// re-testing the raw `execModel` value by hand at each call site.
//
// plan 4551: TWO lanes. The old `sonnet` and `fable` lanes merged into ONE `claude` lane —
// an Opus session orchestrates every claude-lane plan and decides per plan whether to work
// inline or dispatch helpers (scripts/coord/claude-lane-dispatch.mjs holds that rule) — and
// `sol` stays separate.
//
//   icon / label: 🟣 claude, 🔶 sol / 'claude lane', 'sol lane' — the claude lane keeps the
//     old fable glyph, since it is the old fable lane's executor shape (Opus orchestrator,
//     thin-orchestrator doctrine) that survived the merge.
//   hasNativeRun: is this lane requestable as its own `--lane` CLI value on queue-drain.mjs,
//     i.e. does it get its own dedicated oracle invocation (a run whose `requestedLane`
//     matches it one-for-one) rather than riding inside another lane's run? True for
//     `claude`; false for `sol` — plan 3461 made `sol` drain-claimable WITHOUT inventing a
//     `--lane sol` CLI value, so a `sol` plan is admitted under the claude oracle run instead
//     of getting a run of its own.
//   batchable: can the shared conductor execute members of this lane? Both lanes can
//     share trains. Claude follows its dispatch verdict; Sol gets a fresh Opus car
//     using the existing Sol writer recipe. BATCH_LANES derives from this flag.
//   thinOrchestrator: does this lane execute under the thin-orchestrator doctrine (a heavy
//     session driving workers)? True for both lanes since plan 4551 — the plain whole-plan
//     Sonnet-worker dispatch is now a per-plan CHOICE inside the claude lane, not a lane.
//   needsCodexTransport: does this lane's conductor need the codex-CLI transport (Luna/Sol
//     runners) to execute, rather than pure in-process Claude tool calls?
//   dispatchVerdict (plan 5364): does this lane carry the run-time dispatch verdict
//     (`claudeLaneDispatch`: whole-plan-worker vs orchestrator-held) that claim-plan prints and
//     queue-drain attaches to an item? Boolean; true for `claude` only.
//   claimNotice (plan 5364): which doctrine notice claim-plan prints after a claim for this
//     lane — the KIND, not the text (claim-plan owns the text): 'claude-doctrine' (the Claude-
//     lane orchestrator block) or 'codex-substitution' (the Sol lane's short substitution note).
//   generatedRoutineBody (plan 5364): does this lane have a generated cloud-drain routine body
//     of its own (cloud-routine-specs LANES)? Boolean; false for `sol`, whose units ride a
//     claude drain's selection.
//   bulkTripwire (plan 5364): is the bulk-zero-dispatch Stop hook meant to watch this lane's
//     sessions? Boolean; false for `sol`, whose workers are `codex exec` calls, so a zero
//     Task/Agent-subagent count is its expected steady state.
//
// plan 3341 review: `orchestratorTier` (which model tier conducts this lane) was dropped —
// genuinely unread by anything in this codebase (checked via a repo-wide grep before
// removing); re-add it if a real consumer needs it, rather than carrying a field nothing
// reads.
export const EXEC_LANE_TABLE = Object.freeze({
  claude: {
    lane: 'claude',
    icon: '🟣',
    label: 'claude lane',
    hasNativeRun: true,
    batchable: true,
    thinOrchestrator: true,
    needsCodexTransport: false,
    dispatchVerdict: true,
    claimNotice: 'claude-doctrine',
    generatedRoutineBody: true,
    bulkTripwire: true,
  },
  sol: {
    lane: 'sol',
    icon: '🔶',
    label: 'sol lane',
    hasNativeRun: false,
    batchable: true, // Each Sol member runs in a fresh Opus car using the Sol writer recipe.
    thinOrchestrator: true,
    needsCodexTransport: true,
    dispatchVerdict: false,
    claimNotice: 'codex-substitution',
    generatedRoutineBody: false,
    bulkTripwire: false,
  },
});

// The canonical lane names, in table order — what KNOWN_EXEC_LANES and the segment MARKERS
// derive from.
export const EXEC_LANE_NAMES = Object.freeze(Object.keys(EXEC_LANE_TABLE));

// Own-property lookup of a CANONICAL lane name (never a bare `EXEC_LANE_TABLE[lane]`: a plain
// object inherits `Object.prototype`, so `constructor` / `toString` would resolve). Returns
// the frozen-table row or undefined. For callers that already canonicalised and need a flag.
export function execLaneEntry(lane) {
  return lane != null && Object.prototype.hasOwnProperty.call(EXEC_LANE_TABLE, lane)
    ? EXEC_LANE_TABLE[lane]
    : undefined;
}

// plan 9608: who builds a claude-lane plan in the CLOUD. Not a lane: `execModel` still names
// `claude` or `sol`, and a cloud drain's own session is either on the Opus or on the Sonnet line.
// The rule that assigns a plan is cloud-builder.mjs; the names live in this leaf so the routine
// generator and the role table can check them without that module's imports.
export const CLOUD_BUILDERS = Object.freeze(['opus', 'sonnet']);

/** What is wrong with the two builder keys of a routine role table, or null. `cloudBuilderSplit`
 *  keeps the two pools apart, `cloudBuilderOpusCategories` names plan categories Opus always keeps. */
export function cloudBuilderPolicyProblem(table) {
  if (Object.hasOwn(table, 'cloudBuilderSplit') && typeof table.cloudBuilderSplit !== 'boolean')
    return `cloudBuilderSplit must be true or false, not ${JSON.stringify(table.cloudBuilderSplit)}`;
  const categories = table.cloudBuilderOpusCategories;
  if (
    categories !== undefined &&
    (!Array.isArray(categories) || categories.some((c) => !/^[A-Za-z]+$/.test(String(c))))
  )
    return 'cloudBuilderOpusCategories must be a list of plan category names';
  return null;
}
