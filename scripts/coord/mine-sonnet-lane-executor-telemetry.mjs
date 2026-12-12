#!/usr/bin/env node
// scripts/coord/mine-sonnet-lane-executor-telemetry.mjs — plan 2346 Phase 1.
//
// Retrospective mining of "how much do we lose executing sonnet-lane plans on Sonnet vs Opus".
// Both arms already run in production: cloud sonnet-lane drains (sonnet-drain/sonnet-full) execute
// plans directly as claude-sonnet-5, while /orchestrate and /local-drain dispatch sonnet-lane plans
// to OPUS workers. This script builds arm labels from committed telemetry (session docs, plan
// frontmatter, findings sidecars, the landing-queue AUDIT log) and reports per-arm review/rework
// metrics, WITHOUT any new spend — pure repo mining.
//
// Plan 4551 (2026-10-06) merged the sonnet and fable lanes into one `claude` lane. This miner's
// purpose is the OLD-lane comparison, so historical `sonnet` / `fable` stamps keep their own arms
// (`cloud-sonnet`, `local-sonnet-ambiguous`, `cloud-fable`, `local-fable`); a new `claude` stamp
// classifies as `cloud-claude` / `local-claude` (one lane, so no executor-tier split is
// claimed). The filename keeps its old name on purpose (the spec-pass arms miner shells to it).
//
// Usage: node scripts/coord/mine-sonnet-lane-executor-telemetry.mjs [--since YYYY-MM-DD] [--json]

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseAuditRegion } from './landing-queue-lib.mjs';
import { readQueueDoc } from './landing-queue-ref.mjs';
import { collectPlanStamps } from './read-plan-stamps.mjs';
import { DISPATCH_MODES } from './claim-plan-lib.mjs';
import { repoRootFrom } from './scripts-anchor.mjs';
import { readReviewRecord, reviewSubjectId } from './review-record-store.mjs';
import { classifyFinding } from './review-markers.mjs';

// `fileURLToPath`, NOT `new URL(...).pathname`: on Windows the raw URL pathname is
// `/C:/Users/...`, and path.resolve then prepends the cwd drive, yielding `C:\C:\Users\...`
// — the script died with ENOENT on EVERY run here. Pre-existing (filed as plan 2490), fixed
// in this diff rather than left: plan 2488 newly EXPORTS buildPlanIndex(), whose default
// `plansRoot` resolves through this very constant, so shipping it broken would export an
// unusable API — and the correct idiom is already imported two lines below for the CLI guard.
const REPO_ROOT = repoRootFrom(path.dirname(fileURLToPath(import.meta.url)));
const PLANS_ROOT = path.join(REPO_ROOT, 'docs/superpowers/plans');
// plan 3973: the queue doc lives on the coord ref refs/heads/coord/landing-queue (the master-side
// file is a tombstone); read through the ONE accessor, no fetch — this is an offline miner over
// whatever the checkout has already fetched, the same posture its plan-file reads take.

const args = process.argv.slice(2);
const sinceArg = args.includes('--since') ? args[args.indexOf('--since') + 1] : '2026-06-30';
const jsonOut = args.includes('--json');

// ---- Build a plan-id -> {execModel, cloudExec, stage, specReview, planType, dir, path} index
// across ALL plan status folders (archive included) ----
//
// `plansRoot` is a parameter (defaulting to the module's PLANS_ROOT) ONLY so the unit tests can
// hand it a fixture tree — every caller in this file uses the default. Exported for the same
// reason: the stamp-read semantics below are the thing plan 2488 pins, and there is no other way
// to reach them (`main()` walks the real board).
//
// Plan 2495: this used to hand-roll ITS OWN sorted plans-root tree walk — readdirSync the status
// dirs, readdirSync each dir's files, readFileSync each plan, race-handle the mid-walk ENOENT —
// duplicating collectPlanStamps() (read-plan-stamps.mjs) line for line. That was precisely the
// "two implementations of one rule" shape plans 2396/2423/2488 had already retired for the stamp
// READ, one layer up at the WALK. Now there is exactly ONE plans-root tree walk in this repo's
// scripts/, reachable from both this miner and the contracted stamp reader: collectPlanStamps()
// gained `specReview` and `path` as two ADDITIVE keys (plan 2495's own read-plan-stamps.mjs
// comment covers why that is safe for ready-board.mjs, the in-repo `/ready-plans` consumer (and
// was, before plan 2525 retired it, safe for the out-of-repo /cloud-eligibility skill too) — new
// keys it never asked for are invisible to it), so this function just re-shapes that one map
// instead of re-reading and re-parsing every plan file a second way.
//
// `includeArchive: true` because this miner labels HISTORICAL sessions — most of what it mines
// has long since archived, unlike collectPlanStamps()'s other (board-shaped) consumers which
// default to the active folders only.
//
// BEHAVIOR CHANGE, DELIBERATE: the old hand-rolled walk kept the FIRST occurrence of a duplicate
// id across status folders (alphabetically-first folder wins, an artifact of `if (!index.has(id))`
// guarding the write). collectPlanStamps()'s loop keeps the LAST (alphabetically-last folder
// wins — the same resolution `queue-drain.mjs`'s own board read gets). A plan transiently
// duplicated across folders mid-`move-plan` now resolves exactly the way the oracle would, which
// is the entire point of no longer having a second, disagreeing walk.
export function buildPlanIndex(plansRoot = PLANS_ROOT, { readFile } = {}) {
  const index = new Map();
  const stampsById = collectPlanStamps({
    ...(plansRoot === PLANS_ROOT && !readFile ? {} : { root: plansRoot }),
    includeArchive: true,
    ...(readFile ? { readFile } : {}),
  });
  for (const [id, stamps] of Object.entries(stampsById)) {
    const specReview = stamps.specReview;
    const planType =
      specReview?.toLowerCase() === 'exempt-mechanical'
        ? 'mechanical'
        : specReview
          ? 'specced'
          : 'unknown';
    index.set(id, {
      id,
      execModel: stamps.execModel,
      cloudExec: stamps.cloudExec,
      stage: stamps.stage,
      specReview,
      planType,
      dir: stamps.folder,
      path: stamps.path,
    });
  }
  return index;
}

// ---- Parse session docs ----
function listSessionFiles(sessionsDir) {
  const entries = readdirSync(sessionsDir, { withFileTypes: true });
  return entries
    .filter((e) => e.isFile() && e.name.endsWith('.md') && e.name !== 'README.md')
    .map((e) => e.name)
    .filter((name) => {
      const m = name.match(/^(\d{4}-\d{2}-\d{2})-session-/);
      return m && m[1] >= sinceArg;
    });
}

function parsePlanIdsFromSession(text) {
  const ids = new Set();
  // Single-plan sessions: **Plan:** `...NNN-slug.md` ...
  const planLine = text.match(/^\*\*Plan:\*\*.*$/m);
  if (planLine) {
    const m = planLine[0].match(/\/(\d+)-[^/]+\.md/);
    if (m) ids.add(m[1]);
  }
  // Batch sessions: **Members:** bullet list of `path/NNN-slug.md` (plan NNN)
  const membersBlock = text.match(/\*\*Members:\*\*\n([\s\S]*?)(\n\n|\n\*\*)/);
  if (membersBlock) {
    const re = /\/(\d+)-[^/]+\.md`\s*\(plan (\d+)\)/g;
    let m;
    while ((m = re.exec(membersBlock[1]))) {
      ids.add(m[2]);
    }
  }
  return [...ids];
}

function parseHost(text) {
  const m = text.match(/from host `([^`]+)`/) || text.match(/\*\*Host:\*\*\s*`([^`]+)`/);
  return m ? m[1] : null;
}

// plan 2460 Phase 2: the executor-provenance stamp claim-plan.mjs now writes to every
// session stub (`**Executor:** \`<dispatchMode>\` · model \`<modelId>\``), immediately after
// **Host:**. FORWARD-ONLY — no backfill — so a pre-cutover session doc simply has no such
// line and both fields read null, which classifyArm treats as "no stamp, use the existing
// host-shape heuristic" (see its own header comment).
export function parseExecutor(text) {
  const m = text.match(/^\*\*Executor:\*\*\s*`([^`]*)`\s*·\s*model\s*`([^`]*)`/m);
  if (!m) return { modelId: null, dispatchMode: null };
  return { dispatchMode: m[1], modelId: m[2] };
}

function isCompleted(text) {
  return /^\*\*Status:\*\*\s*✅ COMPLETED — closed via done-worktree/m.test(text);
}

function parseReviewMarker(text) {
  // "Review: NITS:sonnet-review f=9 v=1 adj=0 @ sha"  or  "Review: PASS @ sha"  or bare "Review: BUGS-FOUND @ sha"
  const m = text.match(
    /^Review:\s*([A-Z-]+)(?::([a-z-]+))?(?:\s+f=(\d+)\s+v=(\d+)\s+adj=(\d+))?\s*@\s*([0-9a-f]+)/m,
  );
  if (!m) return null;
  return {
    verdict: m[1],
    method: m[2] || null,
    finders: m[3] ? Number(m[3]) : null,
    verifiers: m[4] ? Number(m[4]) : null,
    adjudicated: m[5] ? Number(m[5]) : null,
    sha: m[6],
  };
}

function findingsSidecarPath(sessionFileName, sessionsDir) {
  const base = sessionFileName.replace(/\.md$/, '');
  return path.join(sessionsDir, `${base}.findings.json`);
}

function parseFindingsSidecar(sessionFileName, sessionsDir) {
  const p = findingsSidecarPath(sessionFileName, sessionsDir);
  if (!existsSync(p)) return null;
  try {
    const data = JSON.parse(readFileSync(p, 'utf8'));
    return summarizeFindings(data.findings);
  } catch {
    return null;
  }
}

function summarizeFindings(findings) {
  const list = Array.isArray(findings) ? findings : [];
  const byDisposition = { fixed: 0, wontfix: 0, plan: 0, open: 0 };
  for (const f of list) {
    const type = f.disposition?.type;
    if (type === 'fixed' || type === 'wontfix' || type === 'plan') byDisposition[type]++;
    else if (classifyFinding(f, () => true) === 'open') byDisposition.open++;
  }
  return { total: list.length, byDisposition };
}

// ---- Classify host as cloud-shaped vs local-shaped (empirical, not a config lookup) ----
// Real operator machine names observed in this repo's history are Windows-style hostnames
// (DESKTOP-*, T20*); the cloud container hostname defaults to "vm" unless a specific cloud
// environment was given a distinct name (observed: "cloud-fable-full", "cloud-fable-drain",
// "cloud-fable", "cloud-drain", "cloud-full-drain"). Historical session docs also show "vm" used
// ambiguously for at least two hand-annotated FABLE-full drain sessions before disambiguation
// (`vm` (cloud FABLE-full drain)) — so host alone cannot always separate the cloud-Sonnet arm from
// the cloud-Fable/Opus arm; it CAN separate cloud-shaped from local-shaped hosts.
function hostShape(host) {
  if (!host) return 'unknown';
  const h = host.toLowerCase();
  if (h.startsWith('cloud')) return 'cloud';
  if (h === 'vm') return 'cloud-or-unlabeled';
  return 'local';
}

// plan 2460 Phase 2: `<family>` half of the stamped arm label. Contains-match (not equality)
// so a decorated modelId (e.g. a full model id string) still resolves — same tolerance
// buildPlanIndex's execModel read already applies to decorated frontmatter values.
function familyFromModelId(modelId) {
  const m = (modelId || '').toLowerCase();
  if (m === 'unlabeled') return 'unlabeled';
  if (m.includes('opus')) return 'opus';
  if (m.includes('sonnet')) return 'sonnet';
  if (m.includes('fable')) return 'fable';
  return 'other';
}

// plan 2460 Phase 2: the dispatch-mode → arm-prefix map for a STAMPED claim. `DISPATCH_MODES`
// is IMPORTED (not hand-copied) so this map cannot silently drift from the closed vocabulary
// claim-plan-lib.mjs actually validates against — importing the plain string-array constant
// does not execute any claim-plan git plumbing, so there is no cost to sharing it. The
// coverage assertion below converts "a future DISPATCH_MODES addition this miner hasn't
// caught up with" from a silent confidence-downgrade into a loud load-time failure
// (sonnet-review 2026-07-26, finding on plan 2460).
const ARM_PREFIX_BY_DISPATCH_MODE = {
  'cloud-drain': 'cloud',
  'orchestrate-worker': 'local-orchestrate',
  'local-drain-inline': 'local-drain',
  interactive: 'interactive',
};
// `Object.hasOwn`, not `in`: `in` walks the prototype chain, so a DISPATCH_MODES entry that
// happened to literally BE `"toString"`/`"constructor"`/etc. would read as already-covered
// even with no own entry for it. DISPATCH_MODES is a trusted, hand-authored enum today (never
// parsed text), so this is defense-in-depth rather than a reachable gap — fixed alongside the
// dispatchMode lookup below, which DOES take parsed text and IS reachable.
const missingArmPrefixes = DISPATCH_MODES.filter(
  (mode) => !Object.hasOwn(ARM_PREFIX_BY_DISPATCH_MODE, mode),
);
if (missingArmPrefixes.length > 0) {
  throw new Error(
    `mine-sonnet-lane-executor-telemetry: ARM_PREFIX_BY_DISPATCH_MODE is missing an entry for: ` +
      `${missingArmPrefixes.join(', ')} — add it alongside the DISPATCH_MODES vocabulary change.`,
  );
}

// True for a plan stamp that reads as the Claude lane: the canonical `claude` (plan 4551 writers),
// the old `sonnet` / `fable` stamps, and an absent stamp (review finding 8957af: the cloudExec
// vs host-shape counters tested only 'sonnet', so every new claude-stamped plan went uncounted).
// A plain set on purpose, not canonicalExecLane: this read-only telemetry must never throw on a
// bad historical stamp (see the exec-lane-ok note in classifyArmByHostShape).
const CLAUDE_LANE_STAMPS = new Set(['claude', 'sonnet', 'fable']);
export function isClaudeLaneStamp(execModel) {
  if (execModel == null) return true;
  const stamp = String(execModel).trim().toLowerCase();
  // a blank stamp reads as the default Claude lane, same as canonicalExecLane
  return stamp === '' || CLAUDE_LANE_STAMPS.has(stamp);
}

// Which cloudExecVsHostShape counter a Claude-lane plan bumps: 'falseFromCloud' (cloudExec:false
// landed from a cloud-shaped host), 'trueFromLocal' (cloudExec:true landed from a local host), or null.
export function cloudExecShapeMismatch({ execModel, cloudExec, shape }) {
  if (!isClaudeLaneStamp(execModel)) return null;
  if (cloudExec === 'false' && (shape === 'cloud' || shape === 'cloud-or-unlabeled'))
    return 'falseFromCloud';
  if (cloudExec === 'true' && shape === 'local') return 'trueFromLocal';
  return null;
}

export function classifyArm({ execModel, cloudExec, host, dispatchMode, modelId }) {
  // THE STAMP IS AUTHORITATIVE — plan 2460 Phase 2. When a session's stub carries an
  // executor-provenance stamp, it is a DIRECT record of what executed the claim, not an
  // inference from host shape or a selection-time flag — it outranks every heuristic below.
  // Absent (null, the pre-cutover case — no backfill) falls straight through to the
  // existing host-shape heuristic, completely unchanged, so every already-mined record
  // keeps classifying exactly as it did before this stamp existed.
  let unrecognizedDispatchModeNote = null;
  if (dispatchMode) {
    // `Object.hasOwn`, not a plain bracket lookup (`ARM_PREFIX_BY_DISPATCH_MODE[dispatchMode]`)
    // and not `in`: `dispatchMode` is parsed straight out of session-doc text (parseExecutor,
    // above), so a value like "constructor" or "toString" resolves truthy off
    // Object.prototype on a bracket lookup — minting a nonsense arm from the inherited
    // property AND skipping the unrecognized-mode fallback below entirely (review round 2,
    // confirmed twice, from two independent angles). Precedent: routine-ctl.mjs's
    // `Object.hasOwn(table, needle)` guard on an identically-shaped external-key lookup.
    if (Object.hasOwn(ARM_PREFIX_BY_DISPATCH_MODE, dispatchMode)) {
      const prefix = ARM_PREFIX_BY_DISPATCH_MODE[dispatchMode];
      return { arm: `${prefix}-${familyFromModelId(modelId)}`, confidence: 'high', note: null };
    }
    // A dispatchMode VALUE is present but not one ARM_PREFIX_BY_DISPATCH_MODE recognizes —
    // since that map is asserted complete against the current DISPATCH_MODES vocabulary at
    // load time (the `missingArmPrefixes` throw above), the only way to land here is a stamp
    // written under a RETIRED/renamed mode value (stale history), never a current omission.
    // That is a genuine "the stamp exists but we cannot read it" case, not the same as no
    // stamp at all — falling straight through to the host-shape heuristic below with no
    // record of it would make an unusable stamp look identical to the pre-cutover "no stamp"
    // case it's actually different from. Record it and let the host-shape heuristic still
    // attempt a classification rather than giving up outright.
    unrecognizedDispatchModeNote =
      `dispatchMode "${dispatchMode}" is not in the known DISPATCH_MODES vocabulary — ` +
      'stamp present but unusable, falling back to host shape';
  }
  const hostShapeResult = classifyArmByHostShape({ execModel, cloudExec, host });
  if (!unrecognizedDispatchModeNote) return hostShapeResult;
  return {
    ...hostShapeResult,
    note: hostShapeResult.note
      ? `${unrecognizedDispatchModeNote}; ${hostShapeResult.note}`
      : unrecognizedDispatchModeNote,
  };
}

// The host-shape heuristic classifyArm() falls back to once dispatchMode carries no usable
// stamp (absent, or an unrecognized value — see the note above). Split out to a named
// function purely so classifyArm() can merge in an "unrecognized dispatchMode" note on every
// return path from ONE call site instead of duplicating the merge at each of this function's
// own returns.
function classifyArmByHostShape({ execModel, cloudExec, host }) {
  // HOST SHAPE IS THE PRIMARY SIGNAL, not cloudExec. Empirical finding (this mining run): 56
  // landed execModel:sonnet plans carry cloudExec:true YET landed from a local-shaped host
  // — because /orchestrate (unlike /local-drain) has NO cloudExec
  // exclusion in its own runbook (docs/coord/orchestrator-loop.md), so an operator running plain
  // /orchestrate locally can and does pick up cloud-eligible plans and dispatch them to an Opus
  // worker anyway. cloudExec is a SELECTION-TIME eligibility flag on the plan, not a record of
  // which drain actually executed it — it cannot be trusted as an executor-provenance field.
  // What DOES reliably gate cloud-only execution: a cloud-shaped host can only ever be produced
  // by a session running in a cloud container (sonnet-drain/sonnet-full/fable-drain/fable-full),
  // which always executes plans directly (no Agent-tool dispatch to a worker) — confirmed by
  // this very script's own execution context. A plan's execModel field is fixed at spec time and
  // determines which drain's oracle will offer it, independent of cloudExec.
  const shape = hostShape(host);
  if (execModel === 'sonnet') {
    if (shape === 'cloud' || shape === 'cloud-or-unlabeled') {
      const note =
        cloudExec === 'false'
          ? 'cloud-shaped host but cloudExec:false — plan frontmatter may have changed since landing, or a fable/full lane picked a sonnet-tagged plan'
          : null;
      return { arm: 'cloud-sonnet', confidence: 'high', note };
    }
    // Cannot distinguish an /orchestrate-or-/local-drain Opus-worker dispatch from a plain
    // interactive session on the same machine — this IS the named provenance confound from the
    // plan's spec verdict, and cloudExec does not help resolve it (see comment above).
    return {
      arm: 'local-sonnet-ambiguous',
      confidence: 'low',
      note: 'orchestrate-Opus-dispatch vs interactive session indistinguishable from committed history',
    };
  }
  // exec-lane-ok: read-only telemetry classification whose whole contract is never crashing on
  // bad/historical execModel values (the explicit `unclassified` fallback below is exactly that
  // contract) — resolveExecLane throws by design on anything it doesn't recognize, so forcing a
  // throw-capable call into a never-crash classifier would be the wrong trade. This
  // claude/sonnet/fable/sol chain stays a plain string comparison on purpose (history keeps
  // the old stamps distinguishable).
  if (execModel === 'claude') {
    // Plan 4551: the merged lane. Same never-claim-cloud-by-elimination rule as the fable and
    // sol branches: only an explicit cloud-shaped host is cloud. Confidence is 'low' because one
    // stamp covers an inline Opus session, a Sonnet whole-plan worker and a bulk Luna fan-out,
    // which committed history cannot tell apart.
    const cloudShaped = shape === 'cloud' || shape === 'cloud-or-unlabeled';
    return {
      arm: cloudShaped ? 'cloud-claude' : 'local-claude',
      confidence: 'low',
      note:
        'one Claude lane since plan 4551: inline Opus vs Sonnet whole-plan worker vs Luna ' +
        'fan-out is not recoverable from committed history' +
        (!cloudShaped && shape === 'unknown'
          ? '; no host recorded at all, grouped with local-claude rather than asserted as cloud'
          : ''),
    };
  }
  if (execModel === 'fable') {
    // Mirror the sol-branch fix (below): `shape === 'local' ? … : 'cloud-fable'` folded
    // `unknown` (no host recorded at all) into `cloud-fable` BY ELIMINATION — the worst
    // version of this bug in the file, since it claimed both a provenance AND a single-
    // pathway `confidence: 'high'` certainty the data does not support. Use the sonnet
    // branch's explicit cloud-shape test instead of "not local".
    //
    // Confidence for the unknown case is 'low', the SAME tier as a known-local host, not a
    // new fourth tier: this file's confidence vocabulary is a fixed high/low/none enum (see
    // the "WHAT confidence MEASURES" comment below), and 'low' already covers "more than one
    // committed-history-indistinguishable pathway fits" — an unknown host is consistent with
    // every local-fable pathway (interactive session, /orchestrate Opus dispatch, an
    // /local-drain inline claim) PLUS the possibility the host line was simply never recorded
    // on a cloud-fable session, so it is at least as multi-pathway as a known-local host,
    // never fewer. 'none' ("the configuration itself should not exist") does not fit either —
    // a session doc missing its Host line is an ordinary historical data gap, not an invalid
    // combination.
    const cloudShaped = shape === 'cloud' || shape === 'cloud-or-unlabeled';
    return {
      arm: cloudShaped ? 'cloud-fable' : 'local-fable',
      confidence: cloudShaped ? 'high' : 'low',
      note:
        !cloudShaped && shape === 'unknown'
          ? 'no host recorded at all — cannot confirm local OR cloud provenance; grouped with ' +
            'local-fable (the non-cloud fallback, same as the sonnet branch above) rather than ' +
            'asserted as cloud-fable by elimination, at the same low confidence a known-local ' +
            'host already gets'
          : null,
    };
  }
  // WHAT `confidence` MEASURES (settled here, part 3b, because the sol branch below turned on
  // it): NOT whether the literal underlying LLM matches the arm's family word — cloud-fable is
  // rated 'high' even though a fable-full cloud session's SESSION model is claude-opus-5 on
  // every account (the lane name is the WORKER tier, not the session's literal model; docs/
  // runbooks/cloud-drain-landing.md), and in "inline" thin-orchestrator mode that same Opus
  // session is the one writing the files for a "fable" plan. What confidence actually measures
  // is whether the arm label pins down a SINGLE, distinguishable PRODUCTION PATHWAY (drain
  // claim vs interactive session vs a specific one-shot routine) that could have generated this
  // record's observed shape — 'high' when exactly one pathway fits, 'low' when two or more
  // committed-history-indistinguishable pathways fit (see `local-sonnet-ambiguous`'s note:
  // "orchestrate-Opus-dispatch vs interactive session indistinguishable from committed
  // history" — the canonical example), 'none' when the configuration itself should not exist.
  //
  // plan 3341, premise since overtaken by plan 3414 and plan 3461 (parts 3/3b, 2026-08-26):
  // this branch used to claim sol has no cloud-routine kind at all, that a cloud-shaped host is
  // therefore anomalous (`confidence: 'none'`), AND — the part-3 edit above missed this one —
  // that a LOCAL host is "unambiguous (no drain can produce it)" (`confidence: 'high'`). All
  // three claims were stale by different plans:
  //   - plan 3414 added the `sol-single` one-shot cloud-routine kind (a second cloud pathway).
  //   - plan 3461 made `sol` drain-claimable by BOTH the sonnet-full/fable-full cloud drains
  //     AND `/local-drain` (queue-drain.mjs's lane gate is environment-agnostic; the local
  //     drain skill dispatches a claimed `sol` plan same as any cloud drain would) — this adds
  //     a cloud pathway (drain claim, alongside sol-single and the pre-existing trusted-env
  //     permanent-refusal non-case) AND a LOCAL pathway (an autonomous /local-drain claim,
  //     alongside the pre-existing interactive pickup-plan pathway).
  // So BOTH shapes are now multi-pathway:
  //   cloud-sol: (1) a sonnet-full/fable-full drain claim (ordinary, plan 3461), (2) a
  //     sol-single firing (ordinary, plan 3414), (3) a trusted/limited-egress cloud env — still
  //     a PERMANENT refusal (`sol-env-trusted`, no route to api.openai.com) — a landing from
  //     there would be a genuine anomaly.
  //   local-sol: (1) an interactive pickup-plan session (the only pathway before this land),
  //     (2) an autonomous /local-drain claim (new, plan 3461). Both write files identically —
  //     via `codex exec` per pickup-plan §8.7 — so the FILE-WRITER's identity ("Sol wrote it")
  //     is not in question either way; what's ambiguous is whether an operator was actually
  //     watching, which the sol-lane doctrine's whole point is meant to guarantee (docs/
  //     runbooks/plans-workflow.md § Sol executor lane: "no gate can verify a human is actually
  //     watching, so this half is convention, not code") — exactly the kind of pathway
  //     ambiguity `confidence` exists to flag, not something the "writer" reading can wave away.
  // This classifier's only inputs for the sol branch are `host` (via hostShape) and
  // `execModel` — cloudExec is not consulted here, and no input distinguishes WHICH pathway or
  // environment produced a given host shape (`hostShape`'s own header comment: "empirical, not
  // a config lookup" — observed hostnames like `cloud-fable-full` are per-environment operator
  // naming, not a contracted routine-kind field, and nothing distinguishes an autonomous
  // /local-drain claim's host from an interactive session's). So inventing a pathway-level arm
  // split on either side would be a classification this data cannot support, worse than a
  // coarse one — `local-sol` and `cloud-sol` each stay ONE arm, both now at `confidence: 'low'`
  // (the same word `local-sonnet-ambiguous`/`local-fable` already use for "known shape, unknown
  // which of several pathways it was") — neither 'none' ("should not happen": no longer true
  // for either shape) nor 'high' (would claim a single-pathway certainty neither shape has any
  // more).
  if (execModel === 'sol') {
    // `shape === 'local' ? … : 'cloud-sol'` (the fable branch's own pattern, above) would
    // silently fold `shape === 'unknown'` (no host recorded at all) into `cloud-sol` by
    // elimination — asserting cloud provenance the data does not support. The sonnet branch
    // above gets this right: it checks for the actual cloud-shaped values (`cloud` /
    // `cloud-or-unlabeled`) and treats everything else, `unknown` included, as the non-cloud
    // fallback. Mirror that here rather than inventing a third shape-bucket.
    const cloudShaped = shape === 'cloud' || shape === 'cloud-or-unlabeled';
    return {
      arm: cloudShaped ? 'cloud-sol' : 'local-sol',
      confidence: 'low',
      note: cloudShaped
        ? 'cloud-shaped host on a sol plan — ordinary since plan 3461 (a sonnet-full/fable-full ' +
          'drain claim) or plan 3414 (a sol-single firing); a trusted/limited-egress cloud env ' +
          'is still a permanent refusal and would be a genuine anomaly, but this miner cannot ' +
          'tell the three apart from host/cloudExec/execModel alone — verify the actual cloud ' +
          'env independently before treating an occurrence as suspicious'
        : shape === 'unknown'
          ? 'no host recorded at all — cannot confirm local OR cloud provenance; grouped with ' +
            'local-sol (the non-cloud fallback, same as the sonnet branch above) rather than ' +
            'asserted as cloud-sol by elimination'
          : 'interactive pickup-plan session vs an autonomous /local-drain claim — ' +
            'indistinguishable from committed history (both write via codex exec per ' +
            'pickup-plan §8.7, so this is about which SESSION ran it, not who wrote the code)',
    };
  }
  return {
    arm: 'unclassified',
    confidence: 'none',
    note: `execModel=${execModel} (no plan frontmatter or pre-execModel-era plan)`,
  };
}

// ---- Mine the landing-queue doc's AUDIT log for per-slug contention/requeue events ----
// plan 2482: repointed at landing-queue-lib.mjs's shared parseAuditRegion instead of a
// private regex pair — which GAINS the steal case (attributed to the victim, the
// entry the theft happened TO): this miner had drifted to have no `stole the head
// slot` case at all, so every steal event was silently omitted from contention counts
// before this change. Expect the contention numbers to move upward as a result.
function mineQueueContention(repoDir) {
  const counts = new Map(); // slug -> count of demote/requeue/steal events naming it as the AFFECTED entry
  let q;
  try {
    q = readQueueDoc(repoDir, { fetch: false, fetchIfAbsent: true });
  } catch (err) {
    console.error(
      `mine-sonnet-lane-executor-telemetry: landing-queue doc unreadable — contention counts unavailable this run: ${err.message}`,
    );
    return counts;
  }
  if (q.fault) {
    console.error(
      `mine-sonnet-lane-executor-telemetry: landing-queue doc untrusted — contention counts unavailable this run: ${q.fault.message}`,
    );
    return counts;
  }
  const text = q.doc;
  let entries;
  try {
    entries = parseAuditRegion(text);
  } catch (err) {
    // review [0]: parseAuditRegion throws on ANY sentinel anomaly (missing/out-of-order
    // QUEUE or AUDIT markers — e.g. a concurrent-write race or a hand-corrupted doc), not
    // only the "doc predates the audit region" case this used to be scoped to. Surface it
    // rather than silently returning zero counts for every slug, which would otherwise
    // read as "no contention" instead of "the report is wrong".
    console.error(
      `mine-sonnet-lane-executor-telemetry: landing-queue doc audit parse failed — contention counts unavailable this run: ${err.message}`,
    );
    return counts;
  }
  // plan 3000: `operator-demote` joins the contention verbs. It is a genuine displacement
  // of `slug` by another waiter — the only difference from `demote` is which authority
  // carried it — so omitting it would under-count contention for exactly the heads that
  // needed an operator to move them. This is the plan-2482 writer/reader sync rule applied
  // at the moment a new template is added, rather than discovered later as a silent zero.
  for (const e of entries) {
    if (
      e.verb !== 'demote' &&
      e.verb !== 'operator-demote' &&
      e.verb !== 'requeue' &&
      e.verb !== 'steal'
    )
      continue;
    counts.set(e.slug, (counts.get(e.slug) || 0) + 1);
  }
  return counts;
}

function slugForPlanId(planIndex, id) {
  const rec = planIndex.get(id);
  if (!rec) return null;
  return path.basename(rec.path, '.md');
}

// ---- Main ----
export function main({ repoDir = REPO_ROOT, json = jsonOut, log = console.log } = {}) {
  const sessionsDir = path.join(repoDir, 'docs/handoff/sessions');
  const planIndex = buildPlanIndex(path.join(repoDir, 'docs/superpowers/plans'));
  const sessionFiles = listSessionFiles(sessionsDir);
  const queueContention = mineQueueContention(repoDir);

  const reviewRecords = new Map();
  const perPlanSessions = new Map(); // planId -> [{sessionFile, date}]
  const records = [];
  let droppedNoPlanId = 0;
  let droppedNotCompleted = 0;
  let cloudExecFalseFromCloudHost = 0;
  let cloudExecTrueFromLocalHost = 0;

  for (const fname of sessionFiles) {
    const fullPath = path.join(sessionsDir, fname);
    const text = readFileSync(fullPath, 'utf8');
    const dateMatch = fname.match(/^(\d{4}-\d{2}-\d{2})/);
    const date = dateMatch ? dateMatch[1] : null;

    const planIds = parsePlanIdsFromSession(text);
    if (planIds.length === 0) {
      droppedNoPlanId++;
      continue;
    }
    if (!isCompleted(text)) {
      droppedNotCompleted++;
      continue;
    }

    const host = parseHost(text);
    const { dispatchMode, modelId } = parseExecutor(text);
    const branch = text.match(/^\*\*Branch:\*\*\s*`(?:worktree-)?([^`]+)`/m)?.[1];
    const batchSubject = branch?.startsWith('batch-') ? reviewSubjectId(branch) : null;
    const legacyReview = parseReviewMarker(text);
    const legacyFindings = parseFindingsSidecar(fname, sessionsDir);

    for (const id of planIds) {
      // Offline mining reads the fetched store through its API. A store fault remains a fault,
      // rather than silently reporting an obsolete marker as the current verdict.
      const subject = batchSubject ?? id;
      if (!reviewRecords.has(subject))
        reviewRecords.set(
          subject,
          readReviewRecord(repoDir, subject, 'review', { fetch: false }).record,
        );
      const record = reviewRecords.get(subject);
      const counts = record?.method?.counts;
      const review = record
        ? {
            verdict: record.verdict,
            method: record.method?.lane ?? null,
            finders: counts?.f ?? null,
            verifiers: counts?.v ?? null,
            adjudicated: counts?.adj ?? null,
          }
        : legacyReview;
      const findings = record ? summarizeFindings(record.findings) : legacyFindings;
      if (!perPlanSessions.has(id)) perPlanSessions.set(id, []);
      perPlanSessions.get(id).push({ sessionFile: fname, date });

      const planRec = planIndex.get(id);
      const execModel = planRec?.execModel ?? null;
      const cloudExec = planRec?.cloudExec ?? null;
      const planType = planRec?.planType ?? 'unknown';
      const classification = classifyArm({ execModel, cloudExec, host, dispatchMode, modelId });
      const shapeForStats = hostShape(host);
      const mismatch = cloudExecShapeMismatch({ execModel, cloudExec, shape: shapeForStats });
      if (mismatch === 'falseFromCloud') cloudExecFalseFromCloudHost++;
      if (mismatch === 'trueFromLocal') cloudExecTrueFromLocalHost++;

      const slug = slugForPlanId(planIndex, id);
      const contention = slug ? queueContention.get(slug) || 0 : 0;

      records.push({
        planId: id,
        sessionFile: fname,
        date,
        host,
        execModel,
        cloudExec,
        planType,
        arm: classification.arm,
        confidence: classification.confidence,
        note: classification.note,
        reviewVerdict: review?.verdict ?? null,
        reviewMethod: review?.method ?? null,
        finders: review?.finders ?? null,
        verifiers: review?.verifiers ?? null,
        adjudicated: review?.adjudicated ?? null,
        findingsTotal: findings?.total ?? null,
        findingsFixed: findings?.byDisposition?.fixed ?? null,
        findingsWontfix: findings?.byDisposition?.wontfix ?? null,
        findingsFiledPlan: findings?.byDisposition?.plan ?? null,
        findingsOpen: findings?.byDisposition?.open ?? null,
        queueContentionEvents: contention,
      });
    }
  }

  // Redo proxy: plans touched by >1 distinct COMPLETED session doc (re-picked-up after a park/fail)
  const redoPlanIds = [...perPlanSessions.entries()]
    .filter(([, sessions]) => sessions.length > 1)
    .map(([id]) => id);

  // ---- Aggregate per arm, and per arm x planType (mechanical vs specced) ----
  function freshBucket(key) {
    return {
      key,
      planCount: 0,
      reviewVerdicts: {},
      findingsTotalSum: 0,
      findingsTotalCount: 0,
      findingsFixedSum: 0,
      findingsWontfixSum: 0,
      findingsFiledPlanSum: 0,
      findingsOpenSum: 0,
      queueContentionSum: 0,
      redoCount: 0,
    };
  }
  function accumulate(bucket, rec) {
    bucket.planCount++;
    if (rec.reviewVerdict)
      bucket.reviewVerdicts[rec.reviewVerdict] =
        (bucket.reviewVerdicts[rec.reviewVerdict] || 0) + 1;
    if (rec.findingsTotal !== null) {
      bucket.findingsTotalSum += rec.findingsTotal;
      bucket.findingsTotalCount++;
      bucket.findingsFixedSum += rec.findingsFixed || 0;
      bucket.findingsWontfixSum += rec.findingsWontfix || 0;
      bucket.findingsFiledPlanSum += rec.findingsFiledPlan || 0;
      bucket.findingsOpenSum += rec.findingsOpen || 0;
    }
    bucket.queueContentionSum += rec.queueContentionEvents;
    if (redoPlanIds.includes(rec.planId)) bucket.redoCount++;
  }
  function finalize(bucket) {
    bucket.avgFindingsPerPlan = bucket.findingsTotalCount
      ? +(bucket.findingsTotalSum / bucket.findingsTotalCount).toFixed(2)
      : null;
    bucket.avgQueueContentionPerPlan = bucket.planCount
      ? +(bucket.queueContentionSum / bucket.planCount).toFixed(2)
      : null;
    bucket.redoRate = bucket.planCount ? +(bucket.redoCount / bucket.planCount).toFixed(3) : null;
    return bucket;
  }

  const arms = {};
  const byArmAndPlanType = {};
  for (const rec of records) {
    if (!arms[rec.arm]) arms[rec.arm] = freshBucket(rec.arm);
    accumulate(arms[rec.arm], rec);

    const ptKey = `${rec.arm}::${rec.planType}`;
    if (!byArmAndPlanType[ptKey]) byArmAndPlanType[ptKey] = freshBucket(ptKey);
    accumulate(byArmAndPlanType[ptKey], rec);
  }
  for (const arm of Object.values(arms)) finalize(arm);
  for (const bucket of Object.values(byArmAndPlanType)) finalize(bucket);

  // Fold the planType stratification into each arm's `byPlanType`
  for (const [key, bucket] of Object.entries(byArmAndPlanType)) {
    const [arm, planType] = key.split('::');
    if (!arms[arm].byPlanType) arms[arm].byPlanType = {};
    arms[arm].byPlanType[planType] = bucket;
  }

  const summary = {
    window: { since: sinceArg, sessionFilesScanned: sessionFiles.length },
    drops: { noPlanId: droppedNoPlanId, notCompleted: droppedNotCompleted },
    cloudExecVsHostShape: {
      note: 'cloudExec is a SELECTION-TIME eligibility flag, not executor provenance — see classifyArm comment. These counts show it does not gate /orchestrate.',
      cloudExecTrueFromLocalHost,
      cloudExecFalseFromCloudHost,
    },
    totalPlanSessionRecords: records.length,
    distinctPlanIds: perPlanSessions.size,
    arms,
  };

  if (json) {
    log(JSON.stringify({ summary, records }, null, 2));
  } else {
    log(JSON.stringify(summary, null, 2));
  }
}

// Run only as a CLI (the read-plan-stamps.mjs idiom). A bare `main()` at module scope walked the
// real board on IMPORT, which made the stamp reads above untestable — importing the module to
// call `buildPlanIndex` against a fixture tree would first run the whole mining pass.
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main();
}
