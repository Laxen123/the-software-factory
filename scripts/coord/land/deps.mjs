// @ts-check
// scripts/coord/land/deps.mjs — plan 3961 T3.0: the land spine's dependency container.
//
// WHY THIS EXISTS. A core module under scripts/coord/land/ may import only scripts/coord/** and
// node: builtins (Rule 3, docs/coord/scripts-layout.md) — but the spine
// (done-worktree.mjs) reaches ~37 plain scripts/*.mjs modules that were NOT moving in this plan
// (coord-git.mjs, land-lib.mjs, done-worktree-lib.mjs, … — several of these have
// SINCE moved under scripts/coord/ themselves via the later coord-kit extraction program, plan
// 4096, but this container's own binding of them is unchanged). A core module that needs one of
// them cannot import it directly. Threading a bag of them through every helper
// signature as a parameter is the other option, and it is the churn this migration's own
// parity harness exists to avoid: ~150 helper call sites, most of them many
// frames deep, all rewritten in lockstep with zero behaviour change to prove.
//
// The container is the third option: ONE object, assembled once from the real imports the command
// file already holds, bound into this module's own top-level state, and read back by name at call
// time from wherever a core module needs it. It is deliberately module-level state — not a class,
// not a constructor argument threaded everywhere — because it is bound exactly ONCE, at boot,
// before any land runs, and every reader after that sees the same frozen object. Explicit
// (`bindLandDeps` is a real call site in done-worktree.mjs, not implicit module-load wiring),
// validated (a missing group fails loudly at bind time, never as `undefined` at some call site
// hours later), and frozen (nothing downstream can mutate the wiring after boot).
//
// TWO LEVELS OF CHECKING, DELIBERATELY SPLIT.
//   - `bindLandDeps` checks GROUPS by name only — every group named in LAND_DEPS_GROUPS must be
//     present. It does NOT check members: at T3.0 nothing read a group's members yet, so the
//     member list was not knowable here. plan 5740: the group SHAPE (an object) is the
//     `LandDepsGroups` typedef below, checked by the typecheck, no longer re-checked at bind.
//   - `requireDeps` checks MEMBERS — the same silent-skip discipline as `requireSpine` in
//     scripts/project/land-gates.mjs (a dependency that is absent must fail loudly at the point a
//     module first needs it, never as a quiet `undefined`). Plan 4066 task 0 gave it its
//     production caller: every core module under scripts/coord/land/ that reads this container
//     declares a frozen `CONTAINER_READS` manifest of the members it reads, per group, and
//     scripts/coord/land/container-manifest.mjs asserts every module's whole manifest through
//     this function, ONCE, right after `bindLandDeps` binds the real container in
//     done-worktree.mjs — so a missing or mis-named member now throws here, by name, before any
//     land phase runs, instead of surfacing as a plain `undefined` at its call site. See
//     requireDeps's own docstring and container-manifest.mjs's header for the full mechanism.
//
// TESTING RULE. A unit test that wants FAKE dependencies imports THIS module alone
// (`deps.test.mjs` does exactly that). Importing done-worktree.mjs in the same process binds the
// REAL container as a side effect of module load, and `bindLandDeps` refuses a second bind — so a
// test that needs fakes must never import the command file.
//
// This module imports NOTHING (Rule 3 needs nothing here, and holding injected dependencies is
// the one job that requires no dependencies of its own).

/** The group names bindLandDeps requires. The command file and deps.test.mjs read this SAME list, so neither can drift from what is actually enforced. */
export const LAND_DEPS_GROUPS = Object.freeze([
  'coordGit',
  'ensureCoordReroute',
  'sweepDeferredWorktrees',
  'coordConfig',
  'claimPlanLib',
  'blockedByLib',
  'batchPaths',
  'boardLib',
  'redgreenLib',
  'buildIndexLib',
  'lintPlanIndex',
  'assertNoLandedReversion',
  'landLib',
  'L',
  'worktreePorcelain',
  'reconcileWorktreeBranches',
  'landingQueueLib',
  'landingQueueRef',
  'planBodyState',
  // plan 4534: close-out reads drainRun.readOperatorSpendCeilingUsd lazily.
  'drainRun',
  'planCostBanner',
  'planAdoptBranch',
  // plan 4534: queueDrain.readCloudExecStamp and planCostBanner.promotionSpendHold
  // are supplied by the real module namespaces and checked by CONTAINER_READS.
  'queueDrain',
  'atomicWrite',
  'execModelStamp',
  'coordSessionId',
  // Two synthetic groups: the command file's own spawn primitives (they reach the do-not-edit
  // scripts by name, so they stay in the command file) and the argv-derived boot-time flags.
  'spawn',
  'env',
  // plan 5362: the DRY-run fakes (dry-adapters.mjs's dryGroup) — the one reader of every
  // DW_FAKE_* / DW_TEST_THROW variable; inert (every member answers "unfaked") on a real land.
  'dry',
  'spine',
]);

/**
 * The bound container: every LAND_DEPS_GROUPS name to its group, plus any project-private group
 * a plugin adds (this repo's `projectDry`, scripts/project/land-plugin.mjs `projectDryGroup`).
 * Groups are open records, except `dry`, typed from dry-adapters.mjs: each reading module's
 * CONTAINER_READS manifest names the members it reads, and container-manifest.mjs asserts them
 * once at boot (plan 4066).
 * @typedef {Record<(typeof LAND_DEPS_GROUPS)[number], Record<string, any>> & Record<string, Record<string, any>> & { dry: ReturnType<typeof import('./dry-adapters.mjs').dryGroup> }} LandDeps
 */
/**
 * The core's own groups as the command file passes them to `withProjectGroups`.
 * @typedef {Record<string, Record<string, any>>} LandDepsGroups
 */

/** @type {Readonly<LandDeps> | null} */
let container = null;

/**
 * Bind the land dependency container. Boot-time state: called exactly once, from
 * done-worktree.mjs, after its own consts are defined and before its entrypoint guard runs.
 *
 * Refuses: a second bind (the container is boot-time state, not something later code re-wires);
 * and a MISSING group, by name — every missing group is named in ONE message, not just the
 * first, so a bind fixed one group at a time never has to be re-run to discover the next. plan
 * 5740: the argument's and each group's object shape is the typedef, no longer re-checked here.
 *
 * Freezes the container and each group before returning it, so nothing downstream can mutate the
 * wiring after boot. Groups beyond LAND_DEPS_GROUPS — a project plugin's private groups (see
 * withProjectGroups below) — are optional, but get the same shape check and the same freeze.
 */
/**
 * @param {LandDepsGroups} deps
 * @returns {Readonly<LandDeps>}
 */
export function bindLandDeps(deps) {
  if (container) {
    throw new Error(
      'deps.mjs: bindLandDeps() already bound — the land deps container is boot-time state, not re-bindable',
    );
  }
  const groupNames = [...new Set([...LAND_DEPS_GROUPS, ...Object.keys(deps)])];
  const missing = groupNames.filter((name) => deps[name] === undefined);
  if (missing.length) {
    throw new Error(
      `deps.mjs: bindLandDeps() refused — bad group(s): ${missing.map((n) => `${n} (missing)`).join(', ')}`,
    );
  }
  for (const name of groupNames) {
    try {
      Object.freeze(deps[name]);
    } catch {
      // Most groups here ARE ES module namespace objects (`import * as x from …` in
      // done-worktree.mjs). A namespace object's own [[DefineOwnProperty]] rejects
      // Object.freeze() outright (its exported bindings are configurable: false but
      // writable: true, and freezing needs to flip writable to false, which the exotic
      // object refuses) — but a namespace object is already immutable from the outside:
      // no property can be added, deleted, or reassigned by an importer. There is nothing
      // left for this freeze to enforce, so a refusal here is not a bind failure.
    }
  }
  container = /** @type {Readonly<LandDeps>} */ (Object.freeze({ ...deps }));
  return container;
}

/**
 * The frozen container. Throws if nothing has bound one yet (see bindLandDeps's call site in
 * done-worktree.mjs).
 * @returns {Readonly<LandDeps>}
 */
export function landDeps() {
  if (!container) {
    throw new Error(
      'deps.mjs: landDeps() called before bindLandDeps() — the land spine has not booted its dependency container yet',
    );
  }
  return container;
}

/**
 * Member-level check for ONE already-resolved group object (e.g. `landDeps().coordGit`) — for a
 * core module to assert its own group carries the specific members its moved code calls by name.
 * Mirrors requireSpine (scripts/project/land-gates.mjs): throws naming every missing member (not
 * just the first), otherwise returns `group` unchanged.
 *
 * Plan 4066 task 0 gave this its production caller: scripts/coord/land/container-manifest.mjs's
 * `assertContainerManifests()` calls this once per group, for every core module's declared
 * `CONTAINER_READS` manifest, right after `bindLandDeps` binds the real container in
 * done-worktree.mjs — so a member missing from a bound group now throws here, by name, naming the
 * reading module too, before any land phase runs. Before that plan (T3, plan 3961, is complete)
 * this function had no production caller and only deps.test.mjs exercised it; a member missing
 * from a bound group surfaced only as an ordinary `undefined` wherever a core module read it.
 * container-manifest.test.mjs's own parity test keeps each module's manifest from drifting from
 * the reads its source actually makes, so this function's guarantee stays real as those modules
 * change.
 */
/**
 * plan 5740: thinned to the member check; the group's object shape is the `LandDeps` typedef.
 * @template {Record<string, any>} G
 * @param {G} group
 * @param {readonly string[]} names
 * @param {string} where
 * @returns {G}
 */
export function requireDeps(group, names, where) {
  const missing = names.filter((name) => group[name] === undefined);
  if (missing.length) {
    const has = Object.keys(group);
    throw new Error(
      `deps.mjs: ${where} needs dependency member(s) ${missing.join(', ')}, but the group only carries ` +
        `${has.length ? has.join(', ') : '(nothing)'} — see done-worktree.mjs's bindLandDeps() call (plan 3961 T3.0)`,
    );
  }
  return group;
}

// ── plan 4096 T1: the project plugin's container contract ────────────────────────────────────────
//
// The project layer is an OPTIONAL plugin of the land spine (scripts/project/land-plugin.mjs in
// this repo, loaded by done-worktree.mjs through scripts/coord/optional-import.mjs). A plugin's
// `containerGroups` reach the container through `withProjectGroups` below, in three kinds:
//
//   1. CORE-READ, PROJECT-SUPPLIED GROUPS (PROJECT_GROUP_DEFAULTS). A group some core module reads
//      but only a project can fill. It is in LAND_DEPS_GROUPS, and it has a core default here, so
//      the container still binds — and still passes the plan-4066 member net — with no plugin.
//      Today there is none: plan 5282 retired the only one (`scriptsBattery`, read by the land's
//      deleted scripts-battery gate).
//   2. PROJECT-SUPPLIED `spine` MEMBERS (PROJECT_SPINE_DEFAULTS). Same idea, one member at a time,
//      inside the synthetic `spine` group.
//   3. PROJECT-PRIVATE GROUPS. Any other name the plugin chooses, read only by the project's own
//      modules. No core module reads one, so it needs no core default and no core edit: a plugin
//      adds one simply by returning it. It sits OUTSIDE the plan-4066 member net
//      (container-manifest.mjs), because that net is built from core modules' CONTAINER_READS
//      manifests and a core manifest can never name a group the core does not declare
//      (container-manifest.test.mjs pins that) — so there is nothing for the net to check.
//
// What a plugin may NOT do is REPLACE a group the core binds (every other LAND_DEPS_GROUPS name,
// or any group the command file passes) — withProjectGroups refuses that by name.
//
// Each default is the honest answer for a checkout with no project layer, never a guess: no
// worktree-branch commit guard, no delivery fact.
//
// A default carries every member the core reads (container-manifest.mjs's net asserts the bound
// container, defaults included, so a default missing a member fails the boot — never a quiet
// `undefined`), and container-manifest.test.mjs pins that against the manifests directly.
/** Core-read groups only a project supplies, keyed by group name — see this block's header. */
export const PROJECT_GROUP_DEFAULTS = Object.freeze({
  // plan 5282: empty. The one entry it held (`scriptsBattery`, the land's scripts-battery roster)
  // left with the land's test run; the mechanism stays for the next core-read, project-filled group.
});

/** Container group names a plugin may never use (see withProjectGroups). */
const RESERVED_GROUP_NAMES = new Set(['__proto__']);

/** `spine` members the core reads but only a project can implement — see this block's header. */
export const PROJECT_SPINE_DEFAULTS = Object.freeze({
  recoverMergeTree: () => null,
  SWEEP_CHECKPOINT_PATHSPEC: Object.freeze([]),
  // plan 4502 S1: the land delivery fact close-out records on an archived plan. No project layer
  // → no fact (null), which is the legacy meaning (the archive counts as shipped), never a guess.
  landDeliveryFact: () => null,
  // plan 5897: advisory preflight warning text for a plan whose delivery fact is likely wrong; no project layer -> none.
  seedPhaseAdvisory: () => null,
  // plan 8053: the evidence check behind --correct-delivery; no project layer -> no proof (refused).
  correctionProof: () => null,
});

/**
 * Merge a project plugin's `containerGroups` (or `null` — no project layer) over the core
 * defaults and into the command file's own groups, producing the ONE object bindLandDeps() binds.
 *
 * Accepts, from the plugin: any PROJECT_GROUP_DEFAULTS group (over its default), `spine` members
 * that have a PROJECT_SPINE_DEFAULTS entry, and any project-private group (a name the core
 * neither declares nor binds), which passes through as-is.
 *
 * Refuses, by name: a plugin group that would REPLACE a group the core binds (a LAND_DEPS_GROUPS
 * name without a project default, or any name the command file's own groups carry); a project
 * `spine` member without a core default here (every
 * project-suppliable member must have one, or the plugin-absent boot would miss it); and a core
 * group set that itself owns a project-suppliable group or `spine` member (one owner per name —
 * otherwise which side wins would depend on spread order).
 *
 * plan 5740: the object-shape refusals (core groups, the plugin's containerGroups, each plugin
 * group) are the `LandDepsGroups` typedef now; a plugin's result keys are checked once at the
 * plugin boundary (registry.mjs `checkPluginModule`).
 *
 * @param {LandDepsGroups} coreGroups
 * @param {LandDepsGroups | null} [projectGroups]
 * @returns {LandDepsGroups}
 */
export function withProjectGroups(coreGroups, projectGroups = null) {
  const raw = projectGroups ?? {};
  // Only the plugin's OWN groups count. Copying them onto a null-prototype object once, here,
  // makes every read below own-only by construction, so nothing inherited — a `spine` or a
  // project-supplied group on the plugin object's prototype, or an Object.prototype name — can
  // leak into the merge (gpt-review 4096 rounds 3–5, one class). On a null-prototype target an
  // own `__proto__` key stays an ordinary key, so the reserved-name refusal below still sees it.
  const project = Object.assign(Object.create(null), raw);
  const coreBound = new Set([
    ...LAND_DEPS_GROUPS.filter((k) => !Object.hasOwn(PROJECT_GROUP_DEFAULTS, k) && k !== 'spine'),
    ...Object.keys(coreGroups).filter((k) => k !== 'spine'),
  ]);
  const replacing = Object.keys(project).filter((k) => coreBound.has(k));
  if (replacing.length) {
    throw new Error(
      `deps.mjs: a project plugin never replaces a core group — refused ${replacing.join(', ')} ` +
        `(a plugin supplies ${Object.keys(PROJECT_GROUP_DEFAULTS).join(', ')}, spine members with a ` +
        `PROJECT_SPINE_DEFAULTS entry, or a project-private group under a name the core does not bind)`,
    );
  }
  // A group name becomes a property of the merged container, and an object spread or assignment
  // treats `__proto__` as the prototype setter, not a key — the group would vanish without a word
  // (gpt-review 4096 round 2). `__proto__` is the ONE such name; every other name, `constructor`
  // and `toString` included, is an ordinary own key because every membership test in this
  // function is an own-property test (round 3), never `in`.
  const reserved = Object.keys(project).filter((k) => RESERVED_GROUP_NAMES.has(k));
  if (reserved.length) {
    throw new Error(
      `deps.mjs: a project plugin may not name a container group ${reserved.join(', ')} — ` +
        `the name is prototype-special and would not survive the merge`,
    );
  }
  const coreSpine = coreGroups.spine ?? {};
  const shadowed = Object.keys(coreSpine).filter((k) => Object.hasOwn(PROJECT_SPINE_DEFAULTS, k));
  if (shadowed.length) {
    throw new Error(
      `deps.mjs: the core spine group sets project-suppliable member(s) ${shadowed.join(', ')} — ` +
        `those come from the project plugin or PROJECT_SPINE_DEFAULTS, never both`,
    );
  }
  const projectSpine = project.spine ?? {};
  const undeclared = Object.keys(projectSpine).filter(
    (k) => !Object.hasOwn(PROJECT_SPINE_DEFAULTS, k),
  );
  if (undeclared.length) {
    throw new Error(
      `deps.mjs: a project plugin supplied spine member(s) ${undeclared.join(', ')} with no core ` +
        `default in PROJECT_SPINE_DEFAULTS — add the default first, so the spine still boots without it`,
    );
  }
  const merged = { ...coreGroups };
  for (const [name, fallback] of Object.entries(PROJECT_GROUP_DEFAULTS)) {
    if (Object.hasOwn(coreGroups, name)) {
      throw new Error(
        `deps.mjs: the core groups set "${name}", a project-supplied group — it comes from the ` +
          `project plugin or PROJECT_GROUP_DEFAULTS, never both`,
      );
    }
    merged[name] = Object.hasOwn(project, name) ? project[name] : fallback;
  }
  // Project-private groups: every remaining plugin group that is neither a project-supplied core
  // group (merged just above) nor `spine` (merged just below).
  for (const [name, group] of Object.entries(project)) {
    if (name === 'spine' || Object.hasOwn(PROJECT_GROUP_DEFAULTS, name)) continue;
    merged[name] = group;
  }
  merged.spine = { ...PROJECT_SPINE_DEFAULTS, ...projectSpine, ...coreSpine };
  return merged;
}
