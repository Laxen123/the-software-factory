// @ts-check
// scripts/coord/land/registry.mjs — plan 3961 T1: the land spine's extension-point registry.
//
// WHAT THIS IS. The land spine interleaves generic "land a branch" steps with project-only ones (a
// data-provenance seam, a documentation-coverage checkpoint, the deploy trigger). This module is
// the seam that lets the generic half stop knowing about the project half: a step declares itself
// as an ENTRY in one of the registries, the spine runs each registry in order, and which entries
// exist is a property of the repo's configuration rather than of the spine's source.
//
// It is deliberately PURE — no fs, no child_process, no git, and (Rule 3,
// docs/coord/scripts-layout.md) no import of anything at all. Every function here is a
// total function of its inputs. The IO lives in the spine, which builds the entries and calls
// these runners; that is what makes the registry testable without a git sandbox and what keeps a
// public extraction of scripts/coord/ able to load this file on its own.
//
// ── THE FOUR EXTENSION POINTS ─────────────────────────────────────────────────────────────────
//   landSeams[]      { name, order, check(ctx) -> {ok, seam, message} }
//   contextExtras[]  { name, order, run(ctx) -> object | null }   merged into ctx
//   postMerge[]      { name, order, run(ctx) }                    after the merge is on origin
//   closeOutExtras[] { name, order, run(ctx) }                    after archive/board/INDEX
//
// plan 5282: the fifth point, `prepGates` (the land's test gates and their stage/lifecycle/
// chunking fields), is deleted with the gates — a land runs no tests.
//
// plan 5740: the entry shapes are JSDoc typedefs below, checked by `tsc -p scripts/jsconfig.json`
// (the print-only `typecheck-scripts` push lint). The run-time bag validators those types state —
// the unknown-point refusal, per-key type checks, the unknown-key refusal and the context-key
// collision refusal — are gone. What stays: the one boundary check on a loaded plugin module
// (`checkPluginModule`, the public kit's seam to plugins this typecheck never sees), each point's
// required function, a duplicate-name check over each merged point, and the refusal of a Promise
// from a synchronous runner.
//
// ── WHY EVERY ENTRY CARRIES AN EXPLICIT `order` ───────────────────────────────────────────────
// A project entry frequently belongs BETWEEN two core entries, and the whole point of the split is
// that the core does not know those entries exist — so it cannot place them, and registration
// order alone would force the core to enumerate its extenders. An explicit sort key is the
// smallest thing that lets each side declare only its own position. The values are FLOATS reusing
// the spine's own step labels (`2.5`, `2.55`, `2.67`, `2.672`, `2.68`, `2.69`), so a new
// entry slots between two existing ones with nothing renumbered. They are keys because each entry
// declares one, never because a label is parsed.

/**
 * The land ctx every entry reads. Deliberately open: each entry projects the fields it needs.
 * @typedef {Record<string, any>} LandCtx
 */
/**
 * The diff (changed paths) an `applies()` predicate reads, or null when none is in hand.
 * @typedef {string[] | null} LandDiff
 */
/**
 * A synchronous applicability predicate. No predicate means the entry always applies.
 * @typedef {(diff: LandDiff, ctx: LandCtx) => boolean} AppliesFn
 */
/**
 * What a landSeam's `check(ctx)` returns: `ok: true` to clear, or `ok: false` with the seam code
 * the spine halts on.
 * @typedef {{ ok: boolean, seam: string | null, message: string }} SeamResult
 */
/**
 * A marker family key (review-markers.mjs's MARKER_FAMILIES). A type-only reference: this module
 * still imports nothing at run time.
 * @typedef {keyof typeof import('../review-markers.mjs').MARKER_FAMILIES} MarkerFamilyKey
 */
/**
 * `{ key, lookup, recorder }` for a seam whose halt a recorded marker satisfies (plan 4056).
 * @typedef {{ key: MarkerFamilyKey, lookup: (ctx: LandCtx) => any, recorder: string }} MarkerFamily
 */
/**
 * @typedef {object} LandSeamEntry
 * @property {string} name
 * @property {number} order
 * @property {(ctx: LandCtx) => SeamResult} check
 * @property {AppliesFn} [applies]
 * @property {string} [seamCode] the `--resume <CODE>` name this seam is waived by
 * @property {MarkerFamily} [markerFamily]
 */
/**
 * @typedef {object} ContextExtraEntry
 * @property {string} name
 * @property {number} order
 * @property {(ctx: LandCtx) => Record<string, any> | null | undefined} run
 * @property {AppliesFn} [applies]
 */
/**
 * A `postMerge` or `closeOutExtras` step; `run` may be async and is awaited.
 * @typedef {object} StepEntry
 * @property {string} name
 * @property {number} order
 * @property {(ctx: LandCtx) => unknown} run
 * @property {AppliesFn} [applies]
 */
/**
 * One contributor's entries for a point; `where` names the file that produced them.
 * @template T
 * @typedef {{ where: string, entries: T[] }} Source
 */
/**
 * An entry as the registry holds it: stamped with the `where` of its source.
 * @template T
 * @typedef {T & { where: string }} Registered
 */
/**
 * The source lists for every point, as the core and a plugin contribute them.
 * @typedef {object} RegistrySources
 * @property {Source<LandSeamEntry>[]} [landSeams]
 * @property {Source<ContextExtraEntry>[]} [contextExtras]
 * @property {Source<StepEntry>[]} [postMerge]
 * @property {Source<StepEntry>[]} [closeOutExtras]
 */
/**
 * The built, ordered registries the spine consults.
 * @typedef {object} LandRegistries
 * @property {Registered<LandSeamEntry>[]} landSeams
 * @property {Registered<ContextExtraEntry>[]} contextExtras
 * @property {Registered<StepEntry>[]} postMerge
 * @property {Registered<StepEntry>[]} closeOutExtras
 */
/**
 * The ONE frozen bag every project seam/step factory receives from the spine (plan 3961 D4). Its
 * members are typed here instead of re-checked by name at registration (plan 5740).
 * @typedef {object} SpineBag
 * @property {boolean} DRY
 * @property {(cmd: string, args?: string[], opts?: Record<string, any>) => string} run
 * @property {(...args: any[]) => void} stepLog
 * @property {(code: string, reason: string, state?: any) => void} emitSeam
 * @property {(...args: any[]) => any} readShardGateViews
 */
/**
 * What a project plugin's `landPlugin(spineBag)` returns.
 * @typedef {RegistrySources & { containerGroups?: Record<string, object> }} LandPluginResult
 */

/**
 * The extension points, in the order the spine runs them across a land. Nothing dispatches off this
 * order — buildRegistries builds every point regardless — so it is documentation.
 */
/** @type {readonly ExtensionPoint[]} */
export const EXTENSION_POINTS = Object.freeze([
  'contextExtras',
  'landSeams',
  'postMerge',
  'closeOutExtras',
]);

// Per-point shape: which function keys are required, and which are optional. Kept as data so the
// validator, the error messages and the tests all read one description instead of three.
const POINT_SHAPES = Object.freeze({
  // plan 4056 (the seam fold): three optional fields that let ONE generic driver run a seam
  // end to end, instead of each seam's own bespoke wrapper re-spelling the same seven-step
  // shape (an applicability guard, a marker lookup deliberately outside the `--resume` guard,
  // the resume skip, the check, a stale-marker re-pin + re-check, the rework-halt-that-releases-
  // the-slot, and the marker-table halt). Three wrappers spelled that shape three times, which
  // is the duplication finding `elukwb` names.
  //
  // This IS a widening of an extension point's contract — honestly describable as "a sixth
  // extension point in disguise" — and it is deliberate, bounded, and arrives WITH its adopters
  // in the same change (D-M14/D-M17; two fields declared without adopters were deleted at plan
  // 4042 for exactly that reason). Every field stays OPTIONAL: a seam that declares none is run
  // exactly as it is today.
  //
  //   applies(diff, ctx)   the outer guard the wrapper used to spell inline. No predicate =>
  //                        always applies, as at every other point.
  //   seamCode             the `--resume <CODE>` name this seam is waived by. A seam that
  //                        declares none has no resume valve and is never skipped.
  //   markerFamily         `{ key, lookup, recorder }` for a seam whose halt is satisfied by a
  //                        recorded marker: `key` is a marker-family key (validated for SHAPE
  //                        here and for MEMBERSHIP by the driver, which can import the family
  //                        table this import-free module cannot), `lookup(ctx)` reads the
  //                        marker, `recorder` names the script a stale marker re-pins through.
  //                        A seam that declares none halts bare, with no lookup and no re-pin.
  landSeams: Object.freeze({
    required: ['check'],
    optional: ['applies', 'seamCode', 'markerFamily'],
  }),
  contextExtras: Object.freeze({ required: ['run'], optional: ['applies'] }),
  postMerge: Object.freeze({ required: ['run'], optional: ['applies'] }),
  closeOutExtras: Object.freeze({ required: ['run'], optional: ['applies'] }),
});

/** @typedef {keyof RegistrySources} ExtensionPoint */

/** Pure: is `p` one of the extension point names? Exported so a config validator need not re-list them. */
export function isExtensionPoint(p) {
  return EXTENSION_POINTS.includes(p);
}

/**
 * Pure: the optional field names an entry may carry at `point`, as POINT_SHAPES declares them.
 *
 * Exported so a sibling core module can build its own relay allowlist FROM this declaration
 * instead of hand-listing the same names a second time (see gates-core.mjs's `coreGates`, whose
 * header explains why a hand-written second list is exactly the defect class this registry exists
 * to prevent — a field added here and forgotten there is silently dropped, not an error). Returns
 * a fresh array each call; POINT_SHAPES itself is frozen and never handed out directly.
 */
export function optionalEntryKeys(/** @type {ExtensionPoint} */ point) {
  return [...POINT_SHAPES[point].optional];
}

/**
 * Pure: stamp ONE entry for `point` with its origin, returning a copy.
 *
 * plan 5740: the entry's shape is the typedef for its point, checked by the typecheck; the one
 * run-time check left is the point's required function, because an entry without it would register
 * a step that silently never runs. `where` names the entry's origin (a module path, or 'core').
 *
 * @template {object} T
 * @param {ExtensionPoint} point
 * @param {T} entry
 * @param {string} [where]
 * @returns {Registered<T>}
 */
export function normalizeEntry(point, entry, where = 'unknown') {
  const e = /** @type {Record<string, unknown>} */ (entry ?? {});
  const missing = POINT_SHAPES[point].required.filter((k) => typeof e[k] !== 'function');
  if (missing.length) {
    throw new Error(
      `land-registry: ${point} entry "${String(e.name)}" (${where}) must define ` +
        `${missing.join(', ')}() as a function`,
    );
  }
  return /** @type {Registered<T>} */ ({ .../** @type {object} */ (entry), where });
}

/**
 * Pure: validate + order the entries of ONE extension point.
 *
 * Sort is by `order` ascending, with registration index as a STABLE tiebreak so two entries
 * sharing a key keep the order their source listed them in (deterministic, and a golden over the
 * phase trace therefore cannot flap). Duplicate NAMES are refused outright — two entries sharing
 * a name make every by-name consumer (the resume seams, landSeamCheck) ambiguous, and silently
 * keeping one of them is how a seam stops running.
 */
/**
 * @param {ExtensionPoint} point
 * @param {Source<any>[]} [sources]
 * @returns {Registered<any>[]}
 */
export function buildRegistry(point, sources = []) {
  const entries = [];
  for (const source of sources) {
    const where = source?.where ?? 'unknown';
    // A source with no `entries` key at all is a BUG, not an empty source (review round 1,
    // finding a572d8): `{ where, gates: [...] }` — the plausible typo — used to register nothing
    // and say nothing. An explicitly EMPTY array stays legal; that is a real "this module
    // contributes none".
    if (!source || !('entries' in source)) {
      throw new Error(
        `land-registry: ${point} source ${where} has no "entries" — an empty array is how a ` +
          `source declares it contributes nothing`,
      );
    }
    const list = source.entries;
    if (!Array.isArray(list)) {
      throw new Error(`land-registry: ${point} source ${where} did not provide an array`);
    }
    for (const raw of list) entries.push(normalizeEntry(point, raw, where));
  }
  const seen = new Map();
  for (const e of entries) {
    if (seen.has(e.name)) {
      throw new Error(
        `land-registry: ${point} has two entries named "${e.name}" ` +
          `(${seen.get(e.name)} and ${e.where}) — names are how --resume and every by-name lookup ` +
          `address an entry, so they must be unique`,
      );
    }
    seen.set(e.name, e.where);
  }
  return entries
    .map((e, i) => ({ e, i }))
    .sort((a, b) => a.e.order - b.e.order || a.i - b.i)
    .map(({ e }) => e);
}

/**
 * Pure: build every registry at once. `sources` maps a point name to an array of
 * `{ where, entries }` records — typically the core's own entries followed by each configured
 * plugin module's. A point with no source is an EMPTY registry, never an error: a config-less
 * repo registers nothing and still lands.
 */
/**
 * @param {RegistrySources} [sources]
 * @returns {Readonly<LandRegistries>}
 */
export function buildRegistries(sources = {}) {
  /** @type {Record<string, Registered<any>[]>} */
  const out = {};
  for (const point of EXTENSION_POINTS) out[point] = buildRegistry(point, sources[point] ?? []);
  return /** @type {Readonly<LandRegistries>} */ (Object.freeze(out));
}

/** The keys a plugin's `landPlugin()` result may carry: the four points plus its container groups. */
const PLUGIN_KEYS = Object.freeze([...EXTENSION_POINTS, 'containerGroups']);

const isPlainObject = (/** @type {unknown} */ v) =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Check ONE plugin-supplied entry against its point's typedef, at run time, because a plugin in a
 * kit repo is never typechecked (plan 5740 review round 1). Core entries skip this: the typecheck
 * states their shape. `where` names the plugin and its source.
 *
 * @param {ExtensionPoint} point
 * @param {unknown} entry
 * @param {string} where
 * @param {readonly string[] | null} markerFamilyKeys the known marker family keys, or null to skip
 */
function checkPluginEntry(point, entry, where, markerFamilyKeys) {
  const fail = (/** @type {string} */ what) => {
    throw new Error(`land-registry: ${point} entry ${what} (${where})`);
  };
  if (!isPlainObject(entry)) fail('is not an object');
  const e = /** @type {Record<string, any>} */ (entry);
  if (typeof e.name !== 'string' || !e.name.trim()) fail('has no non-empty "name"');
  const label = `"${e.name}"`;
  if (typeof e.order !== 'number' || !Number.isFinite(e.order)) {
    fail(`${label} needs a finite numeric "order"`);
  }
  const shape = POINT_SHAPES[point];
  for (const k of shape.required) {
    if (typeof e[k] !== 'function') fail(`${label} must define ${k}() as a function`);
  }
  const known = new Set(['name', 'order', ...shape.required, ...shape.optional]);
  const unknown = Object.keys(e).filter((k) => !known.has(k));
  if (unknown.length) fail(`${label} has unknown key(s) ${unknown.join(', ')}`);
  if (e.applies !== undefined && typeof e.applies !== 'function') {
    fail(`${label} has a non-function "applies"`);
  }
  if (e.seamCode !== undefined && (typeof e.seamCode !== 'string' || !e.seamCode.trim())) {
    fail(`${label} has a non-string "seamCode"`);
  }
  if (e.markerFamily !== undefined) {
    const f = e.markerFamily;
    if (!isPlainObject(f)) fail(`${label} has a non-object "markerFamily"`);
    if (typeof f.lookup !== 'function') fail(`${label} must define markerFamily.lookup()`);
    if (typeof f.recorder !== 'string' || !f.recorder.trim()) {
      fail(`${label} needs a non-empty markerFamily.recorder`);
    }
    if (typeof f.key !== 'string' || (markerFamilyKeys && !markerFamilyKeys.includes(f.key))) {
      fail(`${label} names markerFamily.key ${JSON.stringify(f.key)}, not a known marker family`);
    }
  }
}

/**
 * The ONE bag check kept on purpose (plan 5740 S1): the boundary where an OPTIONAL project plugin
 * enters the spine. The public coord kit promises this seam to repos whose plugin the typecheck
 * never sees, so the loaded module must export `landPlugin` as a function, its result may carry
 * only the four points and `containerGroups`, and every entry and container group it hands over
 * is checked against its typedef here (review round 1: a top-level key check alone let a kit
 * plugin's `order: NaN` or `appliesTo` through). Everything behind this boundary trusts the types.
 * Every refusal names the plugin path.
 *
 * Returns a typed caller of the plugin's `landPlugin`, which applies the result checks on the one
 * call the spine makes.
 *
 * @param {unknown} mod the loaded plugin module namespace
 * @param {string} path the plugin's path, for the message
 * @param {{ markerFamilyKeys?: readonly string[] | null }} [opts] the known marker family keys
 * @returns {(spineBag: () => SpineBag) => LandPluginResult}
 */
export function checkPluginModule(mod, path, { markerFamilyKeys = null } = {}) {
  const fn = /** @type {{ landPlugin?: unknown }} */ (mod ?? {}).landPlugin;
  if (typeof fn !== 'function') {
    throw new Error(`land-registry: plugin ${path} must export landPlugin() as a function`);
  }
  return (spineBag) => {
    const result = fn(spineBag);
    if (result === null || typeof result !== 'object' || Array.isArray(result)) {
      throw new Error(`land-registry: plugin ${path} landPlugin() returned no result object`);
    }
    const unknown = Object.keys(result).filter((k) => !PLUGIN_KEYS.includes(k));
    if (unknown.length) {
      throw new Error(
        `land-registry: plugin ${path} landPlugin() returned unknown key(s) ` +
          `${unknown.join(', ')} — valid keys: ${PLUGIN_KEYS.join(', ')}`,
      );
    }
    const r = /** @type {Record<string, any>} */ (result);
    for (const point of EXTENSION_POINTS) {
      if (r[point] === undefined) continue;
      if (!Array.isArray(r[point])) {
        throw new Error(`land-registry: plugin ${path} ${point} is not an array of sources`);
      }
      for (const source of r[point]) {
        const where = `${path}: ${source?.where ?? 'unknown'}`;
        if (!Array.isArray(source?.entries)) {
          throw new Error(`land-registry: plugin ${where} ${point} source has no "entries" array`);
        }
        for (const entry of source.entries) checkPluginEntry(point, entry, where, markerFamilyKeys);
      }
    }
    if (r.containerGroups !== undefined) {
      if (!isPlainObject(r.containerGroups)) {
        throw new Error(`land-registry: plugin ${path} containerGroups must be a plain object`);
      }
      const bad = Object.keys(r.containerGroups).filter(
        (k) => !isPlainObject(r.containerGroups[k]),
      );
      if (bad.length) {
        throw new Error(
          `land-registry: plugin ${path} container group(s) ${bad.join(', ')} must each be a plain object`,
        );
      }
    }
    return /** @type {LandPluginResult} */ (result);
  };
}

// Both synchronous runners below refuse a thenable return. They are sync on purpose — the spine's
// seams and its context extras are computed from state already in hand — and an async one would
// have its Promise read as a truthy object and never awaited, i.e. a predicate that always holds.
// The refused value is marked handled first, and so is whatever its `then()` hands back (a custom
// thenable's can itself reject), so neither resurfaces later as an unhandled rejection (plan 3961
// review rounds 2 and 3; `Promise.resolve(value).catch()` is NOT enough for the second case).
/**
 * @template T
 * @param {T} value
 * @param {string} what
 * @param {string} name
 * @param {string} where
 * @returns {T}
 */
function refuseThenable(value, what, name, where) {
  if (value && typeof (/** @type {any} */ (value).then) === 'function') {
    try {
      const v = /** @type {PromiseLike<unknown>} */ (/** @type {unknown} */ (value));
      const settled = v.then(
        () => {},
        () => {},
      );
      if (settled && typeof settled.then === 'function')
        settled.then(
          () => {},
          () => {},
        );
    } catch {
      /* a thenable whose then() throws is already the caller's bug; the throw below names it */
    }
    throw new Error(
      `land-registry: ${what} "${name}" (${where}) returned a Promise, but this runner is ` +
        `synchronous — its result would never be awaited. Make it synchronous, or move the work ` +
        `to a postMerge/closeOutExtras step, which are awaited.`,
    );
  }
  return value;
}

/**
 * Evaluate an entry's `applies()` predicate. ALWAYS synchronous, at every extension point
 * (review round 2, findings cc6ae9/aa3f53/8dfd76/fbf2e7): `!somePromise` is always false, so an
 * async predicate silently made its gate/extra/step ALWAYS apply — the same silent-inclusion bug
 * as round 1's truthy `ok`, one level down. An entry with no predicate always applies.
 */
/**
 * @param {{ name: string, where: string, applies?: AppliesFn }} entry
 * @param {LandDiff} diff
 * @param {LandCtx} ctx
 * @param {string} what
 */
function entryApplies(entry, diff, ctx, what) {
  if (typeof entry.applies !== 'function') return true;
  return Boolean(
    refuseThenable(entry.applies(diff, ctx), `${what} applies()`, entry.name, entry.where),
  );
}

/**
 * Pure: does this landSeam apply to the land in hand?
 *
 * Exported (plan 4056) so the generic seam driver asks the SAME question, through the same
 * thenable-refusing reader, that every other extension point asks — rather than reading
 * `entry.applies` itself and re-acquiring the async-predicate hole `entryApplies` closes (an
 * `async applies` makes `!promise` false, i.e. the seam always applies). A seam with no
 * predicate always applies.
 */
/**
 * @param {Registered<LandSeamEntry>} seam
 * @param {LandDiff} diff
 * @param {LandCtx} ctx
 */
export function landSeamApplies(seam, diff, ctx) {
  return entryApplies(seam, diff, ctx, 'landSeams entry');
}

/**
 * Run `contextExtras` in order, merging each one's returned object into a copy of `ctx`.
 *
 * Each extra sees the ctx the PREVIOUS extras already extended, so a later extra may build on an
 * earlier one's value (a project's domain-gate view hoist reads the domain lane the lane
 * resolution just computed). Returning `null`/`undefined` contributes nothing. An extra that
 * returns a non-object throws, naming itself.
 *
 * plan 5740: the extra-vs-extra key-collision refusal is gone; extras run in `order`, so a later
 * extra's key wins deterministically.
 *
 * @param {Registered<ContextExtraEntry>[]} extras
 * @param {LandCtx} ctx
 * @param {LandDiff} diff
 * @returns {LandCtx}
 */
export function runContextExtras(extras, ctx, diff) {
  let out = { ...ctx };
  for (const x of extras) {
    if (!entryApplies(x, diff, out, 'contextExtras entry')) continue;
    const add = refuseThenable(x.run(out), 'contextExtras entry', x.name, x.where);
    if (add === null || add === undefined) continue;
    if (typeof add !== 'object' || Array.isArray(add)) {
      throw new Error(
        `land-registry: contextExtras entry "${x.name}" (${x.where}) returned a non-object`,
      );
    }
    out = { ...out, ...add };
  }
  return out;
}

/**
 * Run a plain `{ name, run(ctx) }` registry (`postMerge`, `closeOutExtras`) in order. ASYNC — each
 * step is awaited before the next begins, because these are the two points where the spine's work
 * genuinely is asynchronous (the deploy check talks to a hosting provider's API).
 *
 * Returns the list of entries that ran, so a caller can log or assert coverage. Errors propagate
 * by default; `{ bestEffort: true }` catches each entry's throw OR rejection and reports it in the
 * result instead, which is the contract the close-out extras want — a periodic
 * documentation-coverage sweep must never be why an otherwise-complete land reports failure, and
 * the spine treats it as best-effort today.
 */
/**
 * @param {Registered<StepEntry>[]} entries
 * @param {LandCtx} ctx
 * @param {{ bestEffort?: boolean, diff?: LandDiff }} [opts]
 * @returns {Promise<{ name: string, ok: boolean, error: unknown }[]>}
 */
export async function runStepRegistry(entries, ctx, { bestEffort = false, diff = null } = {}) {
  const ran = [];
  for (const e of entries) {
    // ASYNC, and the `applies()` call is INSIDE the guarded region (review round 1, findings
    // 01f446 / efebc2 / 097b26). Three separate holes closed by this shape:
    //   - postMerge's deploy check is genuine network IO, so an unawaited run() reported the step
    //     complete before it was, and the next step started underneath it;
    //   - a rejected promise escaped `try`/`catch` entirely, so bestEffort did not cover the very
    //     failures it exists for;
    //   - applies() ran outside the guard, so a throwing predicate killed the whole close-out
    //     sweep that bestEffort is meant to protect.
    const step = async () => {
      if (!entryApplies(e, diff, ctx, 'step entry')) return false;
      await e.run(ctx);
      return true;
    };
    if (!bestEffort) {
      if (await step()) ran.push({ name: e.name, ok: true, error: null });
      continue;
    }
    try {
      if (await step()) ran.push({ name: e.name, ok: true, error: null });
    } catch (err) {
      // plan 5736: best-effort covers a step's FAILURE, never a seam halt it emitted. The brand
      // test is seam-exit.mjs's isSeamExit, spelled inline because this module imports nothing.
      if (err && typeof err === 'object' && err[Symbol.for('vetapp.land.SeamExit')] === true)
        throw err;
      ran.push({ name: e.name, ok: false, error: err });
    }
  }
  return ran;
}
