// scripts/coord/land/seam-runner.mjs — plan 5282: the land spine's generic landSeam driver, and the
// `requireSpine` bag check every scripts/project/ seam factory uses.
//
// WHY THIS MODULE EXISTS. Plan 5282 deleted the land gate machinery (gates-runner.mjs and the
// scripts/project/land-gate-*.mjs gate modules) as whole modules. Two small pieces of that
// machinery were never gate code and the kept spine still needs them, so they moved here unchanged
// before the deletion:
//   - the seam driver (`registryEntry`, `landSeamCheck`, `assertKnownMarkerFamily`,
//     `runLandSeamStep`, `runLandSeamPhase`), formerly gates-runner.mjs (plans 4056 / 4066 T3);
//   - `requireSpine`, formerly scripts/project/land-gates.mjs (plan 3961 D4). Its error text
//     still opens with "land-gates:" because the text was moved unchanged; callers pin only the
//     wording after that prefix.
//
// The seam driver reads two container members, declared in CONTAINER_READS below so
// container-manifest.mjs can assert them at boot like every other core module's manifest.
// Imports stay inside scripts/coord/** and node: builtins (Rule 3, docs/coord/scripts-layout.md).
import { landDeps } from './deps.mjs';
import { landSeamApplies } from './registry.mjs';
// plan 4056: the generic seam driver's two halt primitives (steps 6a/6b of runLandSeamStep).
// A sibling-core reach — both live in preflight.mjs and reach nothing spine-resident.
import { emitSeamWithMarkerTable, emitReworkHaltWithRelease } from './preflight.mjs';

// The member-level container-read manifest for this module (plan 4066 task 0 shape) — see
// preflight.mjs's own CONTAINER_READS comment for what asserts it and when.
export const CONTAINER_READS = Object.freeze({
  L: Object.freeze(['MARKER_FAMILIES']),
  spine: Object.freeze(['emitSeam']),
});

/**
 * Refuse a spine bag that is not a plain object, or one missing a named member — BY NAME, so the
 * error says exactly what done-worktree.mjs's spineBag() forgot to add rather than surfacing as a
 * downstream `undefined is not a function` deep inside a gate's run().
 */
export function requireSpine(spine, names, where) {
  if (spine === null || typeof spine !== 'object' || Array.isArray(spine)) {
    throw new Error(
      `land-gates: ${where} needs a spine bag (a plain object of spine helpers) — got ` +
        `${Array.isArray(spine) ? 'an array' : typeof spine}`,
    );
  }
  const missing = names.filter((name) => spine[name] === undefined);
  if (missing.length) {
    const has = Object.keys(spine);
    throw new Error(
      `land-gates: ${where} needs spine member(s) ${missing.join(', ')}, but the bag only ` +
        `carries ${has.length ? has.join(', ') : '(nothing)'} — see done-worktree.mjs's ` +
        `spineBag() (plan 3961 D4)`,
    );
  }
}

/**
 * Look one entry up by name, REFUSING when it is absent.
 *
 * A missing registration must never read as "this step does not apply" — that is the exact
 * silent-skip failure the registry exists to make impossible, and on the land spine it means a gate
 * or a seam quietly stops running with a green land to show for it. The error names the point and
 * everything that IS registered, because the cause is always either a typo'd name at the call site
 * or a project registration module that omitted an expected entry.
 */
function registryEntry(registries, point, name) {
  const found = registries[point].find((e) => e.name === name);
  if (!found) {
    throw new Error(
      `done-worktree: no ${point} entry registered as "${name}" — the spine asked for it by name, ` +
        `so a land would silently skip it. Registered ${point}: ` +
        `${registries[point].map((e) => `${e.name} (${e.where})`).join(', ') || '(none)'}.`,
    );
  }
  return found;
}

/**
 * Ask a registered landSeam for its verdict, handing back the spine's OWN convention —
 * `null` for cleared, `{ code, reason, … }` for halt — so a call site reads exactly as it did when
 * it called the seam function directly. The registry's `{ ok, seam, message }` shape is what
 * crosses the extension-point boundary; this unwraps it again on the inside.
 *
 * The seam is looked up BY NAME and a missing one throws (see registryEntry). That is the point of
 * routing through here rather than keeping the direct call: after T2 moves these implementations
 * into scripts/project/, a project that fails to register one gets an error at the seam it was
 * supposed to guard, not a land that sails past it.
 */
export function landSeamCheck(registries, name, ctx) {
  const r = registryEntry(registries, 'landSeams', name).check(ctx);
  // The SAME strictness runLandSeams applies, and for the same reason (gpt-review acb447): this
  // adapter used to unwrap a private `raw` field the registry's contract does not mention, so a
  // seam returning the DOCUMENTED `{ ok, seam, message }` — which is what a plugin-registered seam
  // will return — yielded `undefined` here, and every call site spells its halt as `if (seam)`.
  // The result was a registered land seam silently reading as CLEARED. There is now exactly one
  // shape crossing the boundary and it is reconstructed here, so that class cannot recur.
  if (!r || typeof r !== 'object') {
    throw new Error(
      `done-worktree: landSeams entry "${name}" returned no result object — a seam must return ` +
        `{ ok, seam, message }`,
    );
  }
  if (typeof r.ok !== 'boolean') {
    throw new Error(
      `done-worktree: landSeams entry "${name}" returned a non-boolean "ok" ` +
        `(${JSON.stringify(r.ok)}) — a seam result must be exactly true or false`,
    );
  }
  if (r.ok) return null;
  if (!r.seam) {
    throw new Error(
      `done-worktree: landSeams entry "${name}" reported a failure with no "seam" code`,
    );
  }
  // The spine's own shape: `{ code, reason }`, which is all any consumer of these reads
  // (emitSeam, emitSeamWithMarkerTable, and emitReworkHaltWithRelease, which takes the object and
  // uses exactly those two fields).
  return { code: r.seam, reason: r.message ?? '' };
}

/**
 * Refuse a `markerFamily.key` that names no real marker family (plan 4056).
 *
 * registry.mjs validates the field's SHAPE and stops there — it is import-free by Rule 3, so it
 * cannot know which keys exist. This module can, so the membership half lands here. It matters
 * because a typo'd key is otherwise silent twice over: the rework halt shows no label, and the
 * preflight-marker record gets no slot for that family, so a later spine-owned re-sha never asks
 * it to re-pin. Both failures look like "nothing happened".
 */
function assertKnownMarkerFamily(name, entry) {
  const D = landDeps();
  const key = entry.markerFamily.key;
  if (!Object.prototype.hasOwnProperty.call(D.L.MARKER_FAMILIES, key)) {
    throw new Error(
      `land-seam driver: landSeams entry "${name}" (${entry.where}) declares markerFamily.key ` +
        `${JSON.stringify(key)}, which is not a known marker family — valid keys: ` +
        `${Object.keys(D.L.MARKER_FAMILIES).join(', ')}`,
    );
  }
}

/**
 * Run a registered landSeam end to end: the ONE generic driver for the seven-step shape three
 * hand-written wrappers used to spell separately (plan 4056, finding `elukwb`).
 *
 * The steps, in the order they have always run:
 *   1. applicability — the entry's own `applies(diff, ctx)`, through the shared reader.
 *   2. the marker LOOKUP, deliberately OUTSIDE the `--resume` guard below (plan 3972): a marker
 *      that exists arms the preflight-tip re-proof even on a waived run, so the lookup follows
 *      applicability, never the resume decision.
 *   3. the `--resume <seamCode>` skip.
 *   4. the seam's own `check(ctx)`, via landSeamCheck.
 *   5. on a hold with NO marker in hand, one mechanical re-pin through the family's recorder
 *      script (plan 1528: a marker stale only because a pure rebase re-sha'd the branch heals
 *      itself), then a fresh lookup and a fresh check; a re-pin REFUSED on non-identical
 *      patch-ids is the rework signal.
 *   6. the halt: a proven-rework hold releases the queue slot first (plan 2170 Ship 2), then the
 *      seam is emitted with the marker-status table (plan 2086).
 *   7. the found marker goes back to the caller, which is what the preflight-marker record reads.
 *
 * A seam declaring NO `markerFamily` runs the degenerate case — no lookup, no re-pin, no rework
 * release, and a BARE `emitSeam` rather than the marker table — which is exactly what a seam with
 * no marker to be satisfied by does today. A seam declaring no `seamCode` has no resume valve.
 *
 * `ctx` is the whole land ctx. The entry's own `check` does its own projection out of it, and the
 * marker found at step 2 is published on `ctx.seamMarker` for the check to read — so no
 * projection field is needed on the entry, which is what keeps this fold to the two fields the
 * registry now declares rather than three.
 *
 * Returns `{ applicable, resumed, marker }`. Steps 5 and 6 exit the process on a halt, so a
 * return always means this seam CLEARED (or never applied, or was waived).
 */
export function runLandSeamStep(registries, name, ctx) {
  const D = landDeps();
  const entry = registryEntry(registries, 'landSeams', name);
  // Validated BEFORE the applicability guard on purpose: a land where this seam does not apply
  // would otherwise sail past a typo'd family key and only fail on some later land whose diff
  // happens to trigger it.
  if (entry.markerFamily) assertKnownMarkerFamily(name, entry);

  const { state, MAIN, slug, wtPath, handoffLayout, resumedPast, seamTimeRepin, changed } = ctx;
  if (!landSeamApplies(entry, changed ?? null, ctx)) {
    return { applicable: false, resumed: false, marker: null };
  }

  const fam = entry.markerFamily ?? null;
  let marker = fam ? fam.lookup(ctx) : null;
  if (entry.seamCode && resumedPast(entry.seamCode)) {
    return { applicable: true, resumed: true, marker };
  }

  const check = () => landSeamCheck(registries, name, { ...ctx, seamMarker: marker });
  let seam = check();

  // The re-pin arm is entered only with a marker-backed seam that found NO marker — the same
  // `if (seam && !marker)` the hand-written wrappers spelled. With a marker already in hand the
  // hold is a real verdict problem, not a stale pin, and re-pinning would say nothing.
  let rework = false;
  if (seam && fam && !marker) {
    const rp = seamTimeRepin(fam.recorder); // plan 3972 F3: the shared one-fetch instance
    if (rp.repinned) {
      marker = fam.lookup(ctx);
      seam = check();
      if (!seam) {
        const label = D.L.MARKER_FAMILIES[fam.key].label.toLowerCase();
        console.log(
          `done-worktree: stale ${label} marker auto re-pinned to HEAD (patch-id-identical ` +
            `rebase, plan 1528) — ${name} seam cleared.`,
        );
      }
    }
    rework = rp.rework === true;
  }

  if (seam) {
    if (!fam) {
      D.spine.emitSeam(seam.code, seam.reason, state);
    } else {
      // ALWAYS emits and process-exits; the marker-table halt below is the non-rework path.
      if (rework) {
        emitReworkHaltWithRelease(
          state,
          D.L.MARKER_FAMILIES[fam.key].label,
          seam,
          MAIN,
          slug,
          wtPath,
          handoffLayout,
        );
      }
      emitSeamWithMarkerTable(seam.code, seam.reason, MAIN, slug, wtPath, handoffLayout, state);
    }
  }
  return { applicable: true, resumed: false, marker };
}

/**
 * Run every registered landSeam that opts into the step-lifecycle shape `runLandSeamStep` drives —
 * declared by carrying a `seamCode` — in the registry's own order (finding `92nebq`, plan 4066 T3).
 *
 * The spine used to NAME its three step-driven seams (status-flip, conclusion-review, and
 * wiki-checkpoint) at three near-identical call sites instead of iterating the registry, which is (core-noun-ok: names the real registered seam this driver replaces three call sites for)
 * exactly the duplication `runPreflightGates` already removed for prepGates (plan 4056, finding
 * `elukwb`) — this is that same fold, one extension point over.
 *
 * `seamCode` is the predicate rather than, say, a new registry field, because it already says what
 * this driver needs to know: a seam with none has no `--resume` valve, so `runLandSeamStep`'s own
 * step 3 could never skip it, and a hand-driven caller could never waive it either — there is
 * nothing left for a generic loop to add. Every seam this driver runs declares one; the two that do
 * not (`review-marker`, `findings-open`) are refused this driver on purpose and stay hand-called,
 * for two DIFFERENT reasons, neither of them incidental:
 *   - `review-marker` attempts its marker re-pin unconditionally, deliberately INCLUDING under
 *     `--resume` (the plan-2170 hoist), while `runLandSeamStep` checks `resumedPast` FIRST and
 *     returns before `check()` runs at all. Driving it through here would invert this driver's own
 *     contract and change the OTHER three seams' repin-under-resume behaviour along with it.
 *   - `findings-open` simply is not this shape: it declares no `applies` and no `markerFamily`
 *     either, and its check reads ctx fields the shared seam ctx does not carry at all, so there is
 *     no uniform call for it to be folded into.
 *
 * Same order, same conditions, same seam codes/message text, same --resume vocabulary as the
 * three hand-written calls this replaces — every driven entry's own `applies`/`check` is
 * unchanged, only the call is now generic.
 *
 * Returns `{ ran, markers }`: `ran` is the driven entries' names, in the order run; `markers` maps
 * each of those names to the marker `runLandSeamStep` found for it (`null` for a seam that found
 * none, or applied but declared no `markerFamily`). That map is the route D-4066-7 found already
 * open — the caller folds exactly the families it already fed into `recordPreflightMarkers` out of
 * it, by name, instead of out of three separately-named locals.
 */
export function runLandSeamPhase(registries, ctx) {
  const driven = registries.landSeams.filter((s) => typeof s.seamCode === 'string');
  const ran = [];
  const markers = {};
  for (const entry of driven) {
    const { marker } = runLandSeamStep(registries, entry.name, ctx);
    ran.push(entry.name);
    markers[entry.name] = marker;
  }
  return { ran, markers };
}
