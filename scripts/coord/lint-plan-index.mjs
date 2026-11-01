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
  sectionBounds,
  stripFencedBlocks,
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
// ONE copy, shared by the two pure-check IO wrappers below (plan 3943 review round 1: the
// inherited-premises wrapper had duplicated it verbatim).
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

// ── Inherited-premises invariant (plan 3943) ───────────────────────────────
// A plan that belongs to a PROGRAM inherits mechanisms it never states — it assumes them
// because the parent program assumed them — and the spec-pass C1 premise check therefore
// never sees them. That is exactly how plan 3858 passed a real spec-pass (53 cited steps
// verified, three premises corrected) and still missed the fatal one: an apply-side hold
// never reaches a judge in any pass, an assumption of the archived parent program 3796.
// So a program child writes its inherited premises DOWN, one line each, and C1 verifies
// them like any other claim.
//
// Scoped to `ready/` ONLY, and deliberately so: `ready/` is the drain's intake, the last
// moment before a child executes unsupervised. A pending-approval/ child is still pre-
// spec-pass (the pass is what WRITES the section), an in-progress/ one is already claimed
// and grandfathered by construction, and archive/ is history. Forward-only in practice:
// at pass time no plan carried `program:` AND rested in `ready/`, so the first run reports
// zero — this lint catches the NEXT program child, not a backlog.
//
// Membership is the frontmatter `program:` key alone, not the prose "child N of M" Status
// line the plan body also describes: a lint must key on a machine-stamped field, and a
// free-prose sentence is neither reliably present nor reliably absent. The Status-line
// form stays a spec-pass (human/session) obligation, per coord/skills/spec-pass/SKILL.md.
//
// Pure core over entries = [{ path, content }], same split as findStageFolderViolations
// above, so the cases are unit-testable without a real git repo.
// Two review-round-1 findings shape how presence is decided, both CONFIRMED:
//   - the heading must be REAL, not one inside a ```md illustration — so the anchor is
//     `sectionBounds` (build-index-lib.mjs), the repo's fence-aware heading scanner, never
//     a bare `^##` regex. A plan showing the expected shape must not thereby satisfy it.
//   - an EMPTY section does not satisfy the check. The point is the premises themselves,
//     one line each; a heading with nothing under it is the shape without the content.
// Presence of at least one non-blank line is all that is judged — nothing semantic, same
// posture as the verdict blocker in plan-promotable-lib.mjs.
export const INHERITED_PREMISES_FOLDER_SCOPE = READY_FOLDER;
export const INHERITED_PREMISES_HEADING_RX = /^##\s+Inherited premises\b/im;

export function findInheritedPremisesViolations(entries) {
  const violations = [];
  for (const { path, content } of entries) {
    const rel = path.slice(PLANS_PREFIX.length);
    const status = rel.split('/')[0];
    if (status !== INHERITED_PREMISES_FOLDER_SCOPE) continue;
    // An empty/absent `program:` is the overwhelming majority — a standalone plan, which
    // this invariant says nothing about.
    if (!readFrontmatterScalar(content, 'program')) continue;
    const bounds = sectionBounds(content, INHERITED_PREMISES_HEADING_RX);
    // Fenced text inside the section is an ILLUSTRATION of the shape, not a premise
    // (review round 2) — stripped before the non-empty test.
    if (bounds && stripFencedBlocks(content.slice(bounds.start, bounds.end)).trim()) continue;
    violations.push(
      `  ${rel.split('/').pop()}: has a \`program:\` tag but no \`## Inherited premises\` ` +
        `section — a program child carries every mechanism it assumes BECAUSE THE PROGRAM ` +
        `assumed it, one line each, naming where in the code each can be verified (the ` +
        `parent keeps the same list under \`## Proven mechanisms\`). Add the section ` +
        `(node scripts/edit-plan.mjs <id> …) before this plan reaches the drain.`,
    );
  }
  return violations;
}

// IO wrapper — the same shared enumeration as checkStageFolderInvariant above.
export function checkInheritedPremisesInvariant(io) {
  const violations = findInheritedPremisesViolations(trackedPlanEntries(io));
  if (violations.length) {
    console.error('');
    console.error(
      'lint-plan-index: inherited-premises invariant FAILED — a program child in ready/ ' +
        'must carry its `## Inherited premises` section (plan 3943):',
    );
    violations.forEach((v) => console.error(v));
    console.error('');
    return 1;
  }
  return 0;
}

// ── Files-this-plan-changes invariant (plan 4376) ──────────────────────────
// The drain's overlap-in-flight check reads ONLY a ready/ plan's `## Files this plan changes`
// list (queue-drain.mjs `buildOverlapContext`), dropping any invalid entry from the surface. A
// malformed or empty list must therefore not silently shrink the surface, so a `ready/` plan
// that HAS the section fails this lint on any invalid entry or when the list is present but
// empty. A MISSING section is deliberately NOT linted: the spec-pass stamp guarantees the list
// on every newly specced code-change plan (findFileListBlocker, plan-promotable-lib.mjs), and a
// plan that slips through simply fails open (never deferred), the harmless direction. Validity
// is plan-file-list.mjs's, the one definition the drain and the stamp share.
// Pure core over entries = [{ path, content }], same shape as findInheritedPremisesViolations.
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
      violations.push(`  ${name}: \`## Files this plan changes\` entry ${inv.line} ${inv.reason}.`);
    }
    if (list.invalid.length === 0 && list.paths.length === 0) {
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
    [checkInheritedPremisesInvariant, 'a program child in ready/ carries no inherited premises'],
    [checkFileListInvariant, 'a ready/ plan carries a malformed file list'],
    [checkNestingInvariant, 'a plan is filed in an illegal category subfolder'],
    [checkDuplicateIdInvariant, 'two plan files share one id'],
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
