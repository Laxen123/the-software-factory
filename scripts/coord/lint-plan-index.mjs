#!/usr/bin/env node
import { currentPlanIo, planEntries, readPlanText } from './plan-reader-io.mjs';
// Plan record and path invariants for the authoritative snapshot. The active list is
// rendered on demand; docs/PLANS-INDEX.md is frozen history (plan 5401 Phase 1).
// Only INDEX's stored SPECS region is compared with the corpus here.
// Exit codes: 0 clean, 1 record/path violation, 2 unexpected error.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gitRepoIsolatedEnv } from './child-env.mjs';
import {
  readFrontmatterScalar,
  classifyPlanPaths,
  PENDING_APPROVAL_FOLDER,
  READY_FOLDER,
  claimedIdOfBasename,
  PLAN_FILENAME_RX,
  renderSpecsBlock,
  spliceSpecsBlock,
} from './build-index-lib.mjs';
import { collectPlans, collectSpecs } from './build-index.mjs';
import { computeDriftIsInherited } from './drift-attribution-lib.mjs';
import { markPushTelemetryHit } from './push-telemetry-lib.mjs';
import { parseFilesThisPlanChanges } from './plan-file-list.mjs';
import { repoRootFrom } from './scripts-anchor.mjs';

const REPO_ROOT = repoRootFrom(dirname(fileURLToPath(import.meta.url)));
const PLANS_PREFIX = 'docs/superpowers/plans/';

// Local plan projections never enter current record validation.
function listTrackedPlanFiles(io = currentPlanIo(REPO_ROOT)) {
  return io
    .list(PLANS_PREFIX.replace(/\/$/, ''), { recursive: true })
    .filter((p) => p.endsWith('.md'));
}
// D7 (plan 1371): pending-approval/ holds ONLY un-reviewed (`stage: stub`) plans — a
// `stage: specced` plan resting there means spec-pass already reviewed the framing but the
// board-pass step never routed it out (a stale/forgotten move). The MIRROR rule ("a `stage:
// stub` plan may not sit in `ready/`") is already enforced at WRITE time by assertSpecReviewOk
// (move-plan.mjs's promotion gate) and the `--ready` mint gate (next-plan-id.mjs's doClaim) —
// this is the READ-time backstop for the OTHER direction only, so it never duplicates those
// gates. A plan with NO `stage` key at all (a legacy plan minted before plan 1292) is not
// flagged — the same grandfather clause `specReviewGateErrorFromValues` (build-index-lib.mjs)
// already documents. Pure core (entries = [{ path, content }], repo-relative path); the IO
// wrapper below feeds it every tracked plan file, keeping the core unit-testable
// without a real git repo.
//
// STAGE_FOLDER_SCOPE is the single folder this invariant is scoped to — exported so a
// second write-time enforcer (board-write-gate.mjs's `gateAppliesToFolder`, plan 2426
// review round 2) can read the scope from the module that owns it instead of hand-rolling
// its own copy of the literal.
export const STAGE_FOLDER_SCOPE = PENDING_APPROVAL_FOLDER;

export function findStageFolderViolations(entries) {
  const violations = [];
  for (const { path, content } of entries) {
    const rel = path.slice(PLANS_PREFIX.length);
    const status = rel.split('/')[0];
    // The invariant is scoped to pending-approval/ ONLY — every other folder (ready/,
    // in-progress/, waiting-*/, archive/, and parked/ since plan 1426) is out of scope
    // here by construction, never checked. parked/ in particular must accept ANY stage
    // (a plan can be frozen mid-review, before or after spec-pass) — this early
    // `continue` already guarantees that without a parked-specific carve-out.
    if (status !== STAGE_FOLDER_SCOPE) continue;
    const stage = readFrontmatterScalar(content, 'stage').toLowerCase();
    if (stage && stage !== 'stub') {
      violations.push(
        `  ${rel.split('/').pop()}: stage: ${stage} in pending-approval/ — route it out ` +
          `(node scripts/move-plan.mjs <id> ready|<waiting-state>); a specced plan must not ` +
          `rest in the stub pen.`,
      );
    }
  }
  return violations;
}

// Every tracked plan file as { path, content }, tolerating a half-staged `git mv` (a path
// listed by `git ls-files` whose working-tree file is momentarily missing is skipped, not a
// crash — not this lint's concern).
// ONE copy, shared by the IO wrappers below.
function trackedPlanEntries(io = currentPlanIo(REPO_ROOT)) {
  return planEntries(io);
}

// IO wrapper: every tracked plan file's { path, content }, fed to the pure check above.
export function checkStageFolderInvariant(io) {
  const violations = findStageFolderViolations(trackedPlanEntries(io));
  if (violations.length) {
    console.error('');
    console.error(
      'lint-plan-index: stage/folder invariant FAILED — pending-approval/ must hold only ' +
        'stage: stub plans:',
    );
    violations.forEach((v) => console.error(v));
    console.error('');
    return 1;
  }
  return 0;
}

// plan 6902: the seedFields lint reads the plan record.
import { readPlanRecord, SEED_FIELD_NAME_RX } from './plan-record.mjs';

// ── Files-this-plan-changes invariant (plan 4376) ──────────────────────────
// The drain's overlap-in-flight check reads ONLY a ready/ plan's `## Files this plan changes`
// list (queue-drain.mjs `buildOverlapContext`), dropping any invalid entry from the surface. A
// malformed or empty list must therefore not silently shrink the surface, so a `ready/` plan
// that HAS the section fails this lint on any invalid entry or when the list is present but
// empty. A MISSING section is deliberately NOT linted: the spec-pass stamp guarantees the list
// on every newly specced code-change plan (findFileListBlocker, plan-promotable-lib.mjs), and a
// plan that slips through simply fails open (never deferred), the harmless direction. Validity
// is plan-file-list.mjs's, the one definition the drain and the stamp share.
// Pure core over entries = [{ path, content }], same shape as findStageFolderViolations.
export const FILE_LIST_FOLDER_SCOPE = READY_FOLDER;

export function findFileListViolations(entries) {
  const violations = [];
  for (const { path, content } of entries) {
    const rel = path.slice(PLANS_PREFIX.length);
    if (rel.split('/')[0] !== FILE_LIST_FOLDER_SCOPE) continue;
    const list = parseFilesThisPlanChanges(content);
    if (!list.present) continue;
    const name = rel.split('/').pop();
    for (const inv of list.invalid) {
      const heading =
        inv.section === 'possible' ? 'Files this plan may change' : 'Files this plan changes';
      violations.push(`  ${name}: \`## ${heading}\` entry ${inv.line} ${inv.reason}.`);
    }
    if (list.invalid.length === 0 && list.definite.length === 0) {
      violations.push(
        `  ${name}: \`## Files this plan changes\` is present but lists no file — an empty ` +
          `list would silently exempt the plan from the overlap-in-flight check.`,
      );
    }
  }
  return violations;
}

// IO wrapper — the same shared enumeration as the checks above.
export function checkFileListInvariant(io) {
  const violations = findFileListViolations(trackedPlanEntries(io));
  if (violations.length) {
    console.error('');
    console.error(
      "lint-plan-index: files-this-plan-changes invariant FAILED — a ready/ plan's list must " +
        'hold only valid entries (plan 4376). Fix with node scripts/edit-plan.mjs <id> …; the ' +
        'rules are in docs/coord/plan-lanes.md:',
    );
    violations.forEach((v) => console.error(v));
    console.error('');
    return 1;
  }
  return 0;
}

// ── seedFields warning (plan 6902) ──────────────────────────────────────────
// A plan's `seedFields:` names the top-level record fields it writes; the drain's overlap check
// trusts it to free the plan from a shared record file. A name that is not a field name at all, or
// is neither in the config's seedShardFields table nor a key the record schema source mentions, is
// almost certainly a typo, and a typo silently frees a plan it should not. WARN only, never block:
// a wrong list costs what a conflict costs today (the land halts), it cannot put wrong data on
// master. The record-schema key source is a text probe of shared/src/schemas.ts (`<name>:` or
// `<name>?:` anywhere), the one cheap source that needs no TypeScript build; a probe that cannot
// read the file skips that half. Archived plans are history and are not checked.
export function findSeedFieldsWarnings(entries, { table = null, schemaText = null } = {}) {
  const inTable = (f) =>
    Boolean(table) &&
    (Object.hasOwn(table.bookkeeping ?? {}, f) ||
      (table.groups ?? []).some((g) => g.fields.includes(f)));
  const warnings = [];
  for (const { path, content } of entries) {
    const rel = path.slice(PLANS_PREFIX.length);
    if (rel.split('/')[0] === 'archive') continue;
    const fields = readPlanRecord(content, { basename: rel.split('/').pop() }).seedFields;
    for (const f of fields ?? []) {
      let why = null;
      if (!SEED_FIELD_NAME_RX.test(f)) why = 'is not a field name';
      else if (
        !inTable(f) &&
        schemaText !== null &&
        !new RegExp(String.raw`\b${f}\??\s*:`).test(schemaText)
      )
        why = 'is in neither the seedShardFields table nor the record schema';
      if (why) warnings.push(`  ${rel.split('/').pop()}: seedFields name "${f}" ${why}.`);
    }
  }
  return warnings;
}

export function checkSeedFieldsWarnings(io, { schemaText } = {}) {
  let text = schemaText;
  if (text === undefined) {
    try {
      text = readFileSync(join(REPO_ROOT, 'shared/src/schemas.ts'), 'utf8');
    } catch {
      text = null;
    }
  }
  let table = null;
  try {
    table = io.config()?.seedShardFields ?? null;
  } catch {
    table = null;
  }
  const warnings = findSeedFieldsWarnings(trackedPlanEntries(io), { table, schemaText: text });
  if (warnings.length) {
    console.error('');
    console.error(
      'lint-plan-index: WARN — seedFields names the record schema and the table do not know ' +
        '(plan 6902; a typo frees a plan from a wait it needs, never blocks):',
    );
    warnings.forEach((w) => console.error(w));
    console.error('');
  }
  return 0;
}

// ── Category-subfolder nesting invariant (plan 2678) ────────────────────────
// A plan may sit flat under its status folder, or one level down in an optional
// lowercase category folder (`parked/denmark/9-X-y.md`). Anything else — two levels of
// nesting, an uppercase/illegal category name, or ANY category under the flat-only
// `archive/` — is a lint failure here, on the FULL tracked corpus, from pre-push.
//
// This check is the enforcement half of the walker in build-index-lib.mjs: the walker
// makes an illegal path VISIBLE (it is classified and returned, never skipped), and this
// turns that visibility into a blocked push with a self-explaining message. Without it the
// rule would be documentation only — and a two-level plan would still enumerate, just into
// surfaces (INDEX bullets, board refs) whose paths nobody validated.
//
// Pure over a path list so the cases are unit-testable without a fixture tree; the message
// is planNestingViolation's, never a second restatement of the rule.
export function findNestingViolations(paths) {
  return classifyPlanPaths(paths, { plansPrefix: PLANS_PREFIX })
    .filter((e) => e.violation)
    .map((e) => `  ${e.violation}`);
}

export function checkNestingInvariant(io) {
  const violations = findNestingViolations(listTrackedPlanFiles(io));
  if (violations.length) {
    console.error('');
    console.error(
      'lint-plan-index: plan-folder nesting FAILED — a plan sits flat under its status ' +
        'folder, or ONE level down in a lowercase [a-z0-9-]+ category folder:',
    );
    violations.forEach((v) => console.error(v));
    console.error('');
    return 1;
  }
  return 0;
}

// ── Same-id invariant (plan 4237 T4) ─────────────────────────────────────────
// Two plan files carrying one id make a bare id ambiguous to move-plan / edit-plan / stamp-* and
// are exactly what the 2026-09-26 re-issue left behind (a rollback commit deleted 4231/4232, the
// counter handed both out again). next-plan-id's floor ref now stops a re-issue; this catches a
// duplicate however it arrives. Only a PLAN-shaped basename counts (PLAN_FILENAME_RX, the
// uppercase category tag — a `130-addendum-…md` note or a dated legacy archive name is not a
// plan), and the id is the one the basename genuinely claims (claimedIdOfBasename).
//
// Grandfathered: the archive lane cannot be renamed by move-plan, so the pairs that predate this
// check are waived by the EXACT archived path of one member — the other member still counts,
// so a THIRD file reusing a waived id is still a duplicate. 213 / 245 / 274 are early-era archive
// pairs from before the plan-777 dup guard; 4232 is the 2026-09-26 re-issue (plan 4237 S5).
// Full repo paths under archive/, never a bare basename (review findings 98b87e / d933f5: a
// basename waiver would also hide a COPY of that file in any other folder).
export const GRANDFATHERED_DUPLICATE_ID_PATHS = Object.freeze([
  'docs/superpowers/plans/archive/213-UI-hero-illustration-followups.md',
  'docs/superpowers/plans/archive/245-Other-repair-landing-page-e2e-stanza-drift.md',
  'docs/superpowers/plans/archive/274-UI-smadjur-in-speciesgate.md',
  'docs/superpowers/plans/archive/4232-Pipe-stage6-shared-service-tag-meaning.md',
]);

export function findDuplicateIdViolations(
  paths,
  { waivedPaths = GRANDFATHERED_DUPLICATE_ID_PATHS } = {},
) {
  const waived = new Set(waivedPaths);
  const byId = new Map();
  for (const p of paths) {
    const base = p.split('/').pop();
    if (!PLAN_FILENAME_RX.test(base) || waived.has(p)) continue;
    const id = claimedIdOfBasename(base);
    if (id === null) continue;
    const key = String(Number(id));
    if (!byId.has(key)) byId.set(key, []);
    byId.get(key).push(p);
  }
  return [...byId]
    .filter(([, ps]) => ps.length > 1)
    .map(([id, ps]) => `  plan id ${id} is carried by ${ps.length} files: ${ps.join(', ')}`);
}

export function checkDuplicateIdInvariant(io) {
  const violations = findDuplicateIdViolations(listTrackedPlanFiles(io));
  if (violations.length) {
    console.error('');
    console.error(
      'lint-plan-index: duplicate plan id — two plan files share an id, so a bare id is ' +
        'ambiguous to every plan tool. Renumber the newer one with a fresh ' +
        '`node scripts/next-plan-id.mjs claim …` id (move-plan --rename):',
    );
    violations.forEach((v) => console.error(v));
    console.error('');
    return 1;
  }
  return 0;
}

// Keep inherited-record tolerance until the corpus leaves master in Phase 4.
// Attribution covers the records and validation code, never the retired INDEX copies.
const PLAN_INPUT_PATHSPECS = [
  'docs/superpowers/plans',
  'coord.config.json',
  'scripts/coord/build-index-lib.mjs',
  'scripts/coord/coord-config.mjs',
  'scripts/coord/plan-file-list.mjs',
  'scripts/lint-plan-index.mjs',
  'scripts/coord/lint-plan-index.mjs',
  'scripts/coord/drift-attribution-lib.mjs',
];

function driftIsInherited({
  repoRoot = REPO_ROOT,
  _exec = execFileSync,
  env = {},
  pathspecs = PLAN_INPUT_PATHSPECS,
} = {}) {
  return computeDriftIsInherited({ repoRoot, pathspecs, _exec, env });
}

function warnInherited(what) {
  console.error(
    `lint-plan-index: WARN — ${what}, but this branch touched no plan validation inputs ` +
      `since its merge-base with origin/master and the working tree is clean over them. ` +
      `Passing inherited master drift (plan 1650); repair the plan through the coord tools.`,
  );
}

// Consult attribution at most once and retain the pre-push telemetry marker.
function makeInheritedDriftChecker(pathspecs = PLAN_INPUT_PATHSPECS) {
  let inherited = null;
  return () => {
    if (inherited === null) {
      markPushTelemetryHit('index', process.env);
      inherited = driftIsInherited({ env: process.env, pathspecs });
    }
    return inherited;
  };
}

export function main({ io = currentPlanIo(REPO_ROOT) } = {}) {
  const inheritedDrift = makeInheritedDriftChecker();
  const checks = [
    [checkStageFolderInvariant, 'a specced plan rests in pending-approval/'],
    [checkFileListInvariant, 'a ready/ plan carries a malformed file list'],
    [checkNestingInvariant, 'a plan is filed in an illegal category subfolder'],
    [checkDuplicateIdInvariant, 'two plan files share one id'],
    [checkSeedFieldsWarnings, 'a plan names a seedFields field nothing knows'], // warns, returns 0
  ];
  for (const [run, what] of checks) {
    const code = run(io);
    if (code === 0) continue;
    if (io.source === 'plans' || !inheritedDrift()) return code;
    warnInherited(what);
  }
  if (!process.argv.includes('--skip-generated-freshness')) {
    const { errors } = collectPlans({
      lsFiles: () => listTrackedPlanFiles(io),
      readFile: (rel) => readPlanText(io, rel),
      loadConfig: () => io.config(),
    });
    errors.forEach((error) => console.error(`lint-plan-index: ${error}`));
    const { specs } = collectSpecs();
    const current = readFileSync(join(REPO_ROOT, 'docs/INDEX.md'), 'utf8');
    const stale = spliceSpecsBlock(current, renderSpecsBlock(specs)) !== current;
    if (stale)
      console.error(
        'lint-plan-index: docs/INDEX.md SPECS region is STALE — regenerate through build-index and publish via the coord tools.',
      );
    if (stale || errors.length) {
      const inherited = makeInheritedDriftChecker([
        ...PLAN_INPUT_PATHSPECS,
        'docs/INDEX.md',
        'docs/superpowers/specs',
        'scripts/build-index.mjs',
        'scripts/coord/build-index.mjs',
      ]);
      if (io.source === 'plans' || !inherited()) return 1;
      warnInherited('the SPECS region is stale or an active plan filename is invalid');
    }
  }
  return 0;
}

// plan 1371: guarded entry point so
// `findStageFolderViolations`/`checkStageFolderInvariant` can be imported by
// lint-plan-index.test.mjs for pure unit tests WITHOUT the module also running main() +
// process.exit() as an import side effect (which would kill the test process before any
// test() body ran — a real bug this file's prior bare `process.exit(main())` had, invisible
// until something first imported it rather than only invoking it as a script).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main());
}
