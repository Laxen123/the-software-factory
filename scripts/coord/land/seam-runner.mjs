// @ts-check
// scripts/coord/land/seam-runner.mjs — plan 5282: the land spine's generic landSeam driver.
//
// WHY THIS MODULE EXISTS. Plan 5282 deleted the land gate machinery (gates-runner.mjs and the
// scripts/project/land-gate-*.mjs gate modules) as whole modules. The seam driver
// (`landSeamCheck`, `runLandSeamStep`, `runLandSeamPhase`, formerly gates-runner.mjs, plans
// 4056 / 4066 T3) was never gate code and the kept spine still needs it, so it moved here.
//
// plan 5740: the bag checks this module used to carry are gone where a type now states them —
// `requireSpine` (the spine bag is the `SpineBag` typedef in registry.mjs), the by-name
// missing-registration refusal, the seam-result shape checks (`SeamResult`) and the marker-family
// membership check (`MarkerFamilyKey`).
//
// The seam driver reads one container member, declared in CONTAINER_READS below so
// container-manifest.mjs can assert them at boot like every other core module's manifest.
// Imports stay inside scripts/coord/** and node: builtins (Rule 3, docs/coord/scripts-layout.md).
import { landDeps } from './deps.mjs';
import { landSeamApplies } from './registry.mjs';
// The record status table is shared by record-backed seam halts.
import { emitSeamWithMarkerTable } from './preflight.mjs';

/** @typedef {import('./registry.mjs').LandRegistries} LandRegistries */
/** @typedef {import('./registry.mjs').LandCtx} LandCtx */

// The member-level container-read manifest for this module (plan 4066 task 0 shape) — see
// preflight.mjs's own CONTAINER_READS comment for what asserts it and when.
export const CONTAINER_READS = Object.freeze({
  spine: Object.freeze(['emitSeam']),
});

/**
 * One landSeam entry by name. The registries are built from typed entries and every by-name caller
 * names a seam the core or the plugin registers; an absent name surfaces as a TypeError at the
 * call (plan 5740 deleted the by-name refusal that used to stand here).
 *
 * @param {LandRegistries} registries
 * @param {string} name
 */
function landSeamEntry(registries, name) {
  return /** @type {LandRegistries['landSeams'][number]} */ (
    registries.landSeams.find((e) => e.name === name)
  );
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
/**
 * @param {LandRegistries} registries
 * @param {string} name
 * @param {LandCtx} ctx
 * @returns {{ code: string, reason: string } | null}
 */
export function landSeamCheck(registries, name, ctx) {
  const r = landSeamEntry(registries, name).check(ctx);
  if (typeof r?.ok !== 'boolean' || (!r.ok && (typeof r.seam !== 'string' || !r.seam))) {
    throw new Error(
      `done-worktree: landSeams entry "${name}" returned ` +
        (typeof r?.ok !== 'boolean'
          ? `a non-boolean "ok" (${JSON.stringify(r?.ok)}) — a seam result is { ok, seam, message }`
          : `a failure with no "seam" code`),
    );
  }
  return r.ok ? null : { code: /** @type {string} */ (r.seam), reason: r.message ?? '' };
}

/**
 * Apply the seam, look up its current record, honor its resume valve, then check and halt.
 * Lookup stays before resume so a waived seam reports the same recorded decision. Keys already
 * survive irrelevant commits and rebases, so the driver never repins or retries a missing record.
 * @param {LandRegistries} registries
 * @param {string} name
 * @param {LandCtx} ctx
 */
export function runLandSeamStep(registries, name, ctx) {
  const D = landDeps();
  const entry = landSeamEntry(registries, name);

  const { state, MAIN, slug, wtPath, handoffLayout, resumedPast, changed } = ctx;
  if (!landSeamApplies(entry, changed ?? null, ctx)) {
    return { applicable: false, resumed: false, marker: null };
  }

  const fam = entry.markerFamily ?? null;
  const marker = fam ? fam.lookup(ctx) : null;
  if (entry.seamCode && resumedPast(entry.seamCode)) {
    return { applicable: true, resumed: true, marker };
  }

  const check = () => landSeamCheck(registries, name, { ...ctx, seamMarker: marker });
  const seam = check();

  if (seam) {
    if (!fam) {
      D.spine.emitSeam(seam.code, seam.reason, state);
    } else {
      emitSeamWithMarkerTable(seam.code, seam.reason, MAIN, slug, wtPath, handoffLayout, state);
    }
  }
  return { applicable: true, resumed: false, marker };
}

/**
 * Run seams declaring a resume code, in registry order, collecting their recorded decisions.
 * Review and findings keep their dedicated drivers because neither declares a resume valve.
 * @param {LandRegistries} registries
 * @param {LandCtx} ctx
 */
export function runLandSeamPhase(registries, ctx) {
  const driven = registries.landSeams.filter((s) => typeof s.seamCode === 'string');
  const ran = [];
  /** @type {Record<string, any>} */
  const markers = {};
  for (const entry of driven) {
    const { marker } = runLandSeamStep(registries, entry.name, ctx);
    ran.push(entry.name);
    markers[entry.name] = marker;
  }
  return { ran, markers };
}
