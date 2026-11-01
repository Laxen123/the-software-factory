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
// chunking fields), is deleted with the gates — a land runs no tests. A configuration naming it is
// refused as an unknown point, never silently ignored.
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
 * The extension points, in the order the spine runs them across a land. Nothing dispatches off this
 * order — buildRegistries builds every point regardless — so it is documentation.
 */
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

/** Pure: is `p` one of the extension point names? Exported so a config validator need not re-list them. */
export function isExtensionPoint(p) {
  return EXTENSION_POINTS.includes(p);
}

function shapeFor(point) {
  const shape = POINT_SHAPES[point];
  if (!shape) {
    throw new Error(
      `land-registry: unknown extension point ${JSON.stringify(point)} ` +
        `(expected one of: ${EXTENSION_POINTS.join(', ')})`,
    );
  }
  return shape;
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
export function optionalEntryKeys(point) {
  return [...shapeFor(point).optional];
}

/**
 * Pure: validate ONE entry for `point`, returning a normalized copy.
 *
 * `where` names the entry's origin (a module path, or 'core') and appears in every error, because
 * the failure this validator exists to make legible is a project's plugin module exporting the
 * wrong shape — an error naming only the entry is one the reader cannot act on.
 *
 * Validation is strict on purpose: an entry with a typo'd key would otherwise register as a gate
 * that silently never runs, which on the land spine is the failure mode with no symptom.
 */
export function normalizeEntry(point, entry, where = 'unknown') {
  const shape = shapeFor(point);
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(`land-registry: ${point} entry from ${where} is not an object`);
  }
  const { name, order } = entry;
  if (typeof name !== 'string' || !name.trim()) {
    throw new Error(`land-registry: a ${point} entry from ${where} has no non-empty "name"`);
  }
  if (typeof order !== 'number' || !Number.isFinite(order)) {
    throw new Error(
      `land-registry: ${point} entry "${name}" (${where}) needs a finite numeric "order" — ` +
        `it is the sort key that places this entry among the others (see this module's header)`,
    );
  }
  for (const key of shape.required) {
    if (typeof entry[key] !== 'function') {
      throw new Error(
        `land-registry: ${point} entry "${name}" (${where}) must define ${key}() as a function`,
      );
    }
  }
  for (const key of shape.optional) {
    // An absent optional key is fine; a present one must have its declared type.
    if (entry[key] === undefined) continue;
    // plan 4056: a landSeam's `--resume` code. This
    // module cannot know the host's SEAM enum (Rule 3), only that a host declaring one means it,
    // so a non-string is an error here rather than a seam whose resume valve silently never
    // matches.
    if (key === 'seamCode') {
      if (typeof entry[key] !== 'string' || !entry[key].trim()) {
        throw new Error(
          `land-registry: ${point} entry "${name}" (${where}) has a non-string "${key}"`,
        );
      }
      continue;
    }
    // plan 4056: `{ key, lookup, recorder }`. SHAPE only — whether `key` names a real marker
    // family is the driver's check, because the family table lives in a module this import-free
    // one may not reach. Both halves matter: a typo'd key with no membership check yields no
    // rework label and no preflight-marker slot, silently, which is the failure mode this
    // registry exists to turn into an error.
    if (key === 'markerFamily') {
      const fam = entry[key];
      if (!fam || typeof fam !== 'object' || Array.isArray(fam)) {
        throw new Error(
          `land-registry: ${point} entry "${name}" (${where}) has a non-object "markerFamily"`,
        );
      }
      const famKeys = new Set(['key', 'lookup', 'recorder']);
      const unknownFam = Object.keys(fam).filter((k) => !famKeys.has(k));
      if (unknownFam.length) {
        throw new Error(
          `land-registry: ${point} entry "${name}" (${where}) has unknown markerFamily key(s) ` +
            `${unknownFam.join(', ')} — valid keys: ${[...famKeys].join(', ')}`,
        );
      }
      for (const strKey of ['key', 'recorder']) {
        if (typeof fam[strKey] !== 'string' || !fam[strKey].trim()) {
          throw new Error(
            `land-registry: ${point} entry "${name}" (${where}) needs a non-empty string ` +
              `markerFamily.${strKey}`,
          );
        }
      }
      if (typeof fam.lookup !== 'function') {
        throw new Error(
          `land-registry: ${point} entry "${name}" (${where}) must define markerFamily.lookup() ` +
            `as a function`,
        );
      }
      continue;
    }
    if (typeof entry[key] !== 'function') {
      throw new Error(
        `land-registry: ${point} entry "${name}" (${where}) has a non-function "${key}"`,
      );
    }
  }
  // Reject keys the point does not define. A plugin that spells `applies` as `appliesTo` would
  // otherwise register a gate whose applies() is missing, i.e. one that always runs — a silent
  // behaviour change rather than an error.
  const known = new Set(['name', 'order', ...shape.required, ...shape.optional]);
  const unknown = Object.keys(entry).filter((k) => !known.has(k));
  if (unknown.length) {
    throw new Error(
      `land-registry: ${point} entry "${name}" (${where}) has unknown key(s) ` +
        `${unknown.join(', ')} — valid keys: ${[...known].join(', ')}`,
    );
  }
  return { ...entry, where };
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
export function buildRegistry(point, sources = []) {
  shapeFor(point);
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
export function buildRegistries(sources = {}) {
  for (const key of Object.keys(sources)) {
    if (!isExtensionPoint(key)) {
      throw new Error(
        `land-registry: sources names "${key}", which is not an extension point ` +
          `(expected one of: ${EXTENSION_POINTS.join(', ')})`,
      );
    }
  }
  const out = {};
  for (const point of EXTENSION_POINTS) out[point] = buildRegistry(point, sources[point] ?? []);
  return Object.freeze(out);
}

// Both synchronous runners below refuse a thenable return. They are sync on purpose — the spine's
// seams and its context extras are computed from state already in hand — and an async one would
// have its Promise read as a truthy object and never awaited, i.e. a seam that always "passes".
// Loud refusal beats that silently (review round 1, alongside findings 01f446/efebc2).
function refuseThenable(value, what, name, where) {
  if (value && typeof value.then === 'function') {
    // Mark it handled before throwing (review round 2, findings e2348b/d4b985). Abandoning the
    // promise here meant a REJECTING one resurfaced later as an unhandled rejection — on the land
    // spine, a process-level crash attributed to the wrong place, long after this useful error
    // was already thrown.
    try {
      // `.then()` returns a NEW promise, and on a custom thenable that one can itself reject
      // (review round 3, finding 8faf63) — so the round-2 fix could create exactly the unhandled
      // rejection it was closing. Swallow both: the original, and whatever .then() handed back.
      const settled = value.then(
        () => {},
        () => {},
      );
      if (settled && typeof settled.then === 'function') {
        settled.then(
          () => {},
          () => {},
        );
      }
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
export function landSeamApplies(seam, diff, ctx) {
  return entryApplies(seam, diff, ctx, 'landSeams entry');
}

/**
 * Run `landSeams` in order, stopping at the FIRST seam that reports `ok: false`.
 *
 * Returns `{ ok, seam, message, name }` — `ok: true` with no seam when every check passed. The
 * stop-at-first contract mirrors what the spine does today (each seam `emitSeam()`s and exits),
 * and matters for a reason beyond cost: the seams are ordered cheapest-first, so reporting the
 * first is reporting the one the operator should act on.
 *
 * A check that returns a non-object, or `ok: false` with no `seam`, is a bug in that entry rather
 * than a land failure to report vaguely — it throws, naming the entry.
 */
export function runLandSeams(seams, ctx) {
  for (const s of seams) {
    const r = refuseThenable(s.check(ctx), 'landSeams entry', s.name, s.where);
    if (!r || typeof r !== 'object') {
      throw new Error(
        `land-registry: landSeams entry "${s.name}" (${s.where}) returned no result object`,
      );
    }
    // STRICT boolean (review round 1, findings 9fcc44/b1096e/68f22c/562bb1). `if (r.ok)` accepted
    // any truthy value, so a seam returning `{ok: 'false', seam: 'BLOCK'}` — a stringified verdict,
    // the shape a JSON round-trip or a shell-ish helper produces — read as PASSED and let an
    // unsafe land through. There are exactly two legal values and anything else is a bug in the
    // entry, reported as such rather than guessed at.
    if (typeof r.ok !== 'boolean') {
      throw new Error(
        `land-registry: landSeams entry "${s.name}" (${s.where}) returned a non-boolean "ok" ` +
          `(${JSON.stringify(r.ok)}) — a seam result must be exactly true or false`,
      );
    }
    if (r.ok) continue;
    if (!r.seam) {
      throw new Error(
        `land-registry: landSeams entry "${s.name}" (${s.where}) reported a failure with no "seam" code`,
      );
    }
    return { ok: false, seam: r.seam, message: r.message ?? '', name: s.name };
  }
  return { ok: true, seam: null, message: '', name: null };
}

/**
 * Run `contextExtras` in order, merging each one's returned object into a copy of `ctx`.
 *
 * Each extra sees the ctx the PREVIOUS extras already extended, so a later extra may build on an
 * earlier one's value (a project's domain-gate view hoist reads the domain lane the lane
 * resolution just computed). Returning `null`/`undefined` contributes nothing. An extra that
 * returns a non-object throws, naming itself.
 *
 * A key COLLISION is refused rather than silently overwritten: two extras both defining the same
 * context key would make the winner depend on registry order, which is exactly the kind of
 * order-dependent invisible coupling a registry is supposed to remove.
 */
export function runContextExtras(extras, ctx, diff) {
  let out = { ...ctx };
  const owner = new Map();
  for (const x of extras) {
    if (!entryApplies(x, diff, out, 'contextExtras entry')) continue;
    const add = refuseThenable(x.run(out), 'contextExtras entry', x.name, x.where);
    if (add === null || add === undefined) continue;
    if (typeof add !== 'object' || Array.isArray(add)) {
      throw new Error(
        `land-registry: contextExtras entry "${x.name}" (${x.where}) returned a non-object`,
      );
    }
    for (const key of Object.keys(add)) {
      if (owner.has(key)) {
        throw new Error(
          `land-registry: contextExtras entries "${owner.get(key)}" and "${x.name}" both define ` +
            `ctx.${key} — which one wins would depend on registry order`,
        );
      }
      owner.set(key, x.name);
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
      ran.push({ name: e.name, ok: false, error: err });
    }
  }
  return ran;
}
