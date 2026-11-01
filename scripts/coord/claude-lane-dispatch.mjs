// scripts/coord/claude-lane-dispatch.mjs — the claude lane's per-plan dispatch rule (plan 4551).
//
// WHAT IT REPLACES. Before plan 4551 there were two Claude lanes. An `execModel: sonnet` stamp
// was a CERTIFICATE written at spec time: it said no judgment remained, so the drain could hand
// the WHOLE plan to one Sonnet worker. Plan 4551 merged `sonnet` and `fable` into one `claude`
// lane, so the stamp no longer carries that certificate. Session decision S1 moves it to run
// time: the Opus orchestrator reads the plan body when it dispatches. A plan whose spec-pass
// front-loaded the calls into `## Execution notes for the drain` may go whole to one Sonnet
// worker (`whole-plan-worker`); any other plan stays with the orchestrator, which works it
// inline or dispatches it task by task while holding the judgment (`orchestrator-held`).
//
// THE PLAN-1704 HARD GATE, NOW A RUN-TIME REFUSAL. Plans that touch the coord mutex /
// write-spine scripts used to be refused `execModel: sonnet` at STAMP time (spec-pass hard
// gate, plan 1704: on those surfaces the load-bearing judgment arrives with the review
// findings, after execution, where no litmus can see it). With no sonnet stamp left to refuse,
// the gate lives here instead: a body naming any COORD_SPINE_PATHS entry is `orchestrator-held`
// even when it carries execution notes, so a spine plan is never handed whole to a Sonnet
// helper. claude-lane-dispatch.test.mjs pins exactly that case.
//
// WHERE THE GATE LOOKS: THE WHOLE BODY. The gate is deliberately broad. A false hit (a spine
// script named only in a do-not-touch list, say) merely keeps the plan with the Opus
// orchestrator, which costs usage; a miss hands a lock / write-spine change to a Sonnet worker,
// which is the plan-1704 failure. A spec-pass that wants a plan to qualify for whole-plan-worker
// must therefore not name spine scripts anywhere in its body.
//
// A DEPENDENCY-FREE LEAF. No imports at all, so any drain, skill helper or hook can call it
// without dragging the coord graph in, and the scripts-module-layout rule (no import outside
// scripts/) holds trivially.

/**
 * The coord mutex / write-spine scripts under the plan-1704 gate, at their CURRENT paths
 * (plan 3962 moved them under scripts/coord/; the old top-level paths are re-export shims).
 * The list is the one the gate's prose names (coord/skills/spec-pass/SKILL.md § Hard gate,
 * docs/coord/plan-lanes.md, docs/coord/review.md). Plan 5398 deleted the same-PC seed lock, so three remain.
 */
export const COORD_SPINE_PATHS = Object.freeze([
  'scripts/coord/battery-lock.mjs',
  'scripts/coord/excl-lock.mjs',
  'scripts/coord/coord-edit.mjs',
]);

const EXECUTION_NOTES_RX = /^##\s+Execution notes for the drain\b/m;

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * One matcher per spine path. A body names a spine script when it contains the full path, OR
 * the basename not glued to a longer file name: preceded by the start of the text, a `/` or `\`
 * (any path form, including a pre-3962 top-level shim path such as `scripts/battery-lock.mjs`), a backtick, a
 * quote, a bracket or whitespace. The match is deliberately broad: a false hit only costs the
 * orchestrator holding a plan it could have handed off, while a miss hands a spine plan to a
 * Sonnet worker, which is the failure the gate exists to stop.
 */
const SPINE_MATCHERS = COORD_SPINE_PATHS.map((path) => {
  const base = path.slice(path.lastIndexOf('/') + 1);
  return {
    path,
    basenameRx: new RegExp(`(?:^|[^A-Za-z0-9_.-])${escapeRegExp(base)}(?![A-Za-z0-9_])`),
  };
});

/** The first COORD_SPINE_PATHS entry the body names, or null. */
export function spinePathNamedIn(body) {
  const text = String(body ?? '');
  for (const { path, basenameRx } of SPINE_MATCHERS) {
    if (text.includes(path) || basenameRx.test(text)) return path;
  }
  return null;
}

/**
 * Decide how the claude lane dispatches one plan.
 *
 * @param {{ body: string }} input — the plan file's full text (frontmatter included is fine).
 * @returns {{ mode: 'whole-plan-worker' | 'orchestrator-held', reason: string }}
 *   `whole-plan-worker` only when the body has a `## Execution notes for the drain` heading
 *   AND names no coord spine script anywhere in the body; otherwise `orchestrator-held`, with a reason naming the
 *   condition that failed. The spine check is reported first, because it holds the plan even
 *   when execution notes are present.
 */
export function claudeLaneDispatch({ body } = {}) {
  const text = String(body ?? '');
  const spine = spinePathNamedIn(text);
  if (spine) {
    return {
      mode: 'orchestrator-held',
      reason:
        `names coord spine path ${spine} (plan-1704 hard gate): the orchestrator holds this ` +
        'plan and never hands it whole to a Sonnet worker.',
    };
  }
  if (!EXECUTION_NOTES_RX.test(text)) {
    return {
      mode: 'orchestrator-held',
      reason:
        'no "## Execution notes for the drain" section: the spec-pass did not front-load the ' +
        'calls, so the orchestrator works it inline or dispatches it task by task.',
    };
  }
  return {
    mode: 'whole-plan-worker',
    reason:
      'has "## Execution notes for the drain" and names no coord spine path: it may go whole ' +
      'to one Sonnet worker.',
  };
}
