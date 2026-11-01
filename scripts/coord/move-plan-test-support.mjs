import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
// Shared fixtures and helpers for the move-plan test siblings.

import assert from 'node:assert/strict';
export { assert };
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
export { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync };
import { spawnSync } from 'node:child_process';
export { spawnSync };
import { join, dirname } from 'node:path';
export { join, dirname };
import { fileURLToPath, pathToFileURL } from 'node:url';
export { fileURLToPath, pathToFileURL };

import {
  rewriteBlockedByHeader,
  resolvePlanRel,
  VALID_TARGETS,
  assertBlockedByOk,
  assertBlockedByNamesPlanOk,
  assertTripConditionOk,
  assertUnblockOk,
  assertCostBannerOk,
  assertPromotionSpendOk,
  spentGoClauseNote,
  assertSpecReviewOk,
  assertRespecOk,
  assertEvidenceFloorOk,
  assertGrillQuestionsOk,
  assertGrillExitOk,
  GRILL_BLOCKED_BY_DEFAULT,
  // plan 4069
  AXIS_TAGS,
  AXIS_TAGS_BY_UNBLOCK,
  GRILL_AXIS_TAGS,
  assertBlockedByAxisTagOk,
  assertGrillQuestionsStructureOk,
  assertGrillQuestionAxisTagsOk,
  assertGrillQuestionsNotStaleOk,
  GRILL_ANSWERED_MARKERS,
  assertGrillQuestionsNotDuplicateOk,
  syncBoardPlanRefs,
  reconcileBoardForMove,
  boardModeFor,
  describeBoardSync,
  claimHolderError,
  parseMoveTarget,
  statusOf,
  statusPathOf,
  planRenameGrammar,
  renameLaneError,
  RENAMEABLE_STATUSES,
  describeClaimHolder,
} from './move-plan.mjs';
export {
  rewriteBlockedByHeader,
  resolvePlanRel,
  VALID_TARGETS,
  assertBlockedByOk,
  assertBlockedByNamesPlanOk,
  assertTripConditionOk,
  assertUnblockOk,
  assertCostBannerOk,
  assertPromotionSpendOk,
  spentGoClauseNote,
  assertSpecReviewOk,
  assertRespecOk,
  assertEvidenceFloorOk,
  assertGrillQuestionsOk,
  assertGrillExitOk,
  GRILL_BLOCKED_BY_DEFAULT,
  AXIS_TAGS,
  AXIS_TAGS_BY_UNBLOCK,
  GRILL_AXIS_TAGS,
  assertBlockedByAxisTagOk,
  assertGrillQuestionsStructureOk,
  assertGrillQuestionAxisTagsOk,
  assertGrillQuestionsNotStaleOk,
  GRILL_ANSWERED_MARKERS,
  assertGrillQuestionsNotDuplicateOk,
  syncBoardPlanRefs,
  reconcileBoardForMove,
  boardModeFor,
  describeBoardSync,
  claimHolderError,
  parseMoveTarget,
  statusOf,
  statusPathOf,
  planRenameGrammar,
  renameLaneError,
  RENAMEABLE_STATUSES,
  describeClaimHolder,
};
// The ONE authority for a claim ref's name, in both live shapes (round-3 review fix,
// findings f4c9b3/12ef2c/06453e) — used to build expected ref strings in the
// claimHolderError unit tests below, never a hand-built `refs/claims/<id>` literal.
import { claimRef, legacyClaimRef } from './coord-refs.mjs';
export { claimRef, legacyClaimRef };
import { splitBoard, dataRowsOf } from './board-lib.mjs';
export { splitBoard, dataRowsOf };
// Review round 2 (R2-9): the axis vocabulary's real leaf-module source — move-plan.mjs now
// imports and re-exports these under the same names, so the identity check below proves the
// re-export actually resolves to axis-tags.mjs rather than a second, drifted copy.
import {
  AXIS_TAGS as AXIS_TAGS_LEAF,
  AXIS_TAGS_BY_UNBLOCK as AXIS_TAGS_BY_UNBLOCK_LEAF,
  GRILL_AXIS_TAGS as GRILL_AXIS_TAGS_LEAF,
} from './axis-tags.mjs';
export { AXIS_TAGS_LEAF, AXIS_TAGS_BY_UNBLOCK_LEAF, GRILL_AXIS_TAGS_LEAF };

for (const name of [
  'COORD_SESSION_ID',
  'CLAUDE_CODE_SESSION_ID',
  'CODEX_SESSION_ID',
  'CODEX_THREAD_ID',
  'GROK_SESSION_ID',
])
  delete process.env[name];
import { PLAN_FILENAME_RX, MUTATION_BANNER_LABEL } from './build-index-lib.mjs';
export { PLAN_FILENAME_RX, MUTATION_BANNER_LABEL };
import { isNonFastForward, readCoordOpJournal } from './coord-git.mjs';
export { isNonFastForward, readCoordOpJournal };
import { execModelDefaultLane } from './exec-model-default-lib.mjs';
export { execModelDefaultLane };
import { LANE_SEGMENTS } from './plan-lane-segments.mjs';
export { LANE_SEGMENTS };

// Plan 3656: the Tier-0 `exempt-mechanical` backfill stamps whatever lane
// `scripts/exec-model-default.json` names, so the basename segment these assertions expect
// follows the toggle rather than a pinned lane — a flip must never turn the suite red.
export const DEFAULT_LANE = execModelDefaultLane();
// plan 4551: only a WRITABLE marker (SOL-) counts; the legacy FABLE- row is the claude lane's
// optional marker and is never what a promotion stamps.
export const DEFAULT_SEG =
  LANE_SEGMENTS.find((s) => !s.legacy && s.lane === DEFAULT_LANE)?.marker ?? '';

// Each test file that creates isolated repos imports test-helpers/isolated-plan-repo.mjs first.
// Its inherited-git-env clear (GIT_DIR / GIT_WORK_TREE / …) makes every `git -C <tmpdir>` call
// here and every spawned move-plan child honor -C <tmpdir>, never the real repo.

export const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
export const MOVE_PLAN = join(SCRIPTS_DIR, 'move-plan.mjs');
// plan 3958: same rationale as build-index-lib.test.mjs's own `sw()` — MUTATION_BANNER_LABEL is
// the kit's neutral 'DATA-WRITE' default there, not vetapp's real 'SEED-WRITE' row, and is the
// IDENTITY function on vetapp itself (where the label really is 'SEED-WRITE').
export const sw = (s) => s.replaceAll('SEED-WRITE', MUTATION_BANNER_LABEL);
export const BANNER = sw('> 🟥 **SEED-WRITE: YES** — mutates seed');

// plan 3958: this module ships as-is into the public coord-kit, so a shipped core test must not
// pin THIS repo's real coord.config.json planCategories/planNaming rows (the kit's own config
// carries neither at all) — fixed, portable fixtures (today's real vetapp values, kept as a
// snapshot) for the pure-function unit tests below that used to read the module-level literals
// directly. A CLI (subprocess) test that needs this SAME gate enforced writes an equivalent
// coord.config.json into its isolated fixture root instead (loadCoordConfig reads off disk,
// uncommitted is fine; see done-worktree.test.mjs's precedent) — a fixture repo has none of its
// own by default, which is D1's "empty = no gate" degrade, proven separately below.
export const VETAPP_PLAN_CATEGORIES = {
  allowlist: ['Coord', 'Pipe', 'Infra', 'DQ', 'App', 'UI', 'SEO', 'Biz', 'MAIL', 'Other'],
  evidenceGated: ['Pipe', 'DQ', 'App', 'UI'],
};
export const VETAPP_PLAN_NAMING = {
  countryTokenHints: [
    { token: 'gb', code: 'uk' },
    { token: 'britain', code: 'uk' },
    { token: 'england', code: 'uk' },
    { token: 'sweden', code: 'se' },
    { token: 'sverige', code: 'se' },
    { token: 'svenska', code: 'se' },
    { token: 'norway', code: 'no' },
    { token: 'norge', code: 'no' },
    { token: 'denmark', code: 'dk' },
    { token: 'danmark', code: 'dk' },
  ],
  stageTokens: {
    category: 'Pipe',
    tokens: ['render', 'extract', 'consensus', 'gates', 'apply', 'grammar'],
  },
};

// Bare plan body (no frontmatter / Status / Trip-condition) for the error-path tests
// that used the pre-1797 minimal makeRepoWithPlan scaffold — those tests exercise
// gates that must fire regardless of body richness, so they keep the bare body while
// riding the same shared isolated-plan-repo scaffold as every other test (plan 1797;
// the shared scaffold's tracked status folders preserve the original guarantee that
// a `git mv` dest exists, so a gate throw — not ENOENT — is what's under test).
export const MINIMAL_PLAN_BODY = [
  sw('> 🟩 **SEED-WRITE: no**'),
  '',
  '# 050-Infra-foo',
  '',
  'Body.',
  '',
].join('\n');

// Run move-plan.mjs as a subprocess with cwd in the temp repo; capture exit + IO.
// `scriptPath` lets the happy-path test run the COPY inside the temp repo (so the
// spawned build-index resolves REPO_ROOT to the temp repo, not the real one).
// Body extracted to the shared runTool (plan 1797); only the MOVE_PLAN default stays.

// Default plan body for the isolated repo: a frontmatter summary (so build-index
// renders a clean bullet) PLUS — since plan 619 — a **Status:** line and a
// `## Trip-condition` section, so a move into waiting-trip/ passes the new
// body-state gate (a waiting-trip target now requires a concrete trip-condition).
export const DEFAULT_PLAN_BODY = [
  '---',
  'summary: Test plan for the move-plan happy path',
  '---',
  '',
  sw('> 🟩 **SEED-WRITE: no**'),
  // plan 1260: a parseable Cost forecast banner, so a move INTO ready/ passes the new
  // cost-banner gate (a bannerless promotion to ready/ is now refused).
  '> 💰 **Cost forecast:** $0 — no LLM spend.',
  '',
  '**Status:** 📋 READY — opened 2026-06-01.',
  '',
  '# 050-Infra-foo',
  '',
  'Body.',
  '',
  '## Trip-condition',
  '',
  'Revive if X recurs.',
  '',
].join('\n');

// The shared isolated-plan-repo scaffold (test-helpers/isolated-plan-repo.mjs — this
// suite pioneered it, plan 1797 extracted it) with this suite's defaults baked in.
// build-index.mjs resolves REPO_ROOT from its OWN __dirname (not cwd), so the
// happy path can only be exercised end-to-end against the REAL repo UNLESS the
// tool tree is copied there — the scaffold copies it, so the spawned build-index
// touches the temp repo. Options (plan 619) let a test seed the plan in any folder
// with any body; the `movePlan` key is the COPIED tool inside the temp repo.

// plan 4357: commit + push a second, tracked plan file (id 051) so a `--blocked-by "plan 051 …"`
// resolves to a real plan in the isolated fixture.
export function addBlockerPlan(repo, folder = 'ready') {
  const rel = `docs/superpowers/plans/${folder}/051-Infra-blocker.md`;
  writeFileSync(join(repo.dir, rel), `---\nsummary: x\n---\n\n# 051 blocker\n`);
  repo.g('add', rel);
  repo.g('commit', '-qm', 'add blocker plan 051');
  repo.g('push', '-q', 'origin', 'master');
}

// Force EXACTLY ONE non-ff push during a subprocess move-plan: install a one-shot
// pre-push hook in `dir` that, the first time move-plan pushes, advances origin/master
// (a sibling clone pushes a NEUTRAL file — never the plan body or INDEX, so the retry's
// `pull --ff-only` is unobstructed even with the preserved dirty plan body) and then
// lets our push proceed → the remote rejects it non-ff → withRetry re-runs. A sentinel
// guarantees the hook fires once, so the second attempt's push lands cleanly.
// This is the subprocess analogue of coord-git.test.mjs's `cloneOf`-pushes-during-mutate
// trick (we can't inject a callback mid-subprocess, so we hook the push itself).
// plan 4514: `siblingWrite` ({ rel, content }) makes the sibling's advance edit THAT file
// instead of the neutral one — how a test races a sibling's board edit against the move.
export function installOneShotNonFfHook(dir, origin, siblingWrite = null) {
  const sibRel = siblingWrite?.rel ?? 'sibling-neutral.txt';
  const sibContent = siblingWrite?.content ?? 'theirs\n';
  const posix = (p) => p.replace(/\\/g, '/');
  const hooksDir = join(dir, '.git', 'hooks');
  mkdirSync(hooksDir, { recursive: true });
  const sentinel = join(dir, '.git', 'nonff-fired');
  const fixture = join(dir, '.git', 'sibling-push.mjs');
  writeFileSync(
    fixture,
    [
      "import { execFileSync } from 'node:child_process';",
      "import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';",
      "import { tmpdir } from 'node:os';",
      "import { join } from 'node:path';",
      // git exports GIT_DIR/GIT_WORK_TREE/… into the pre-push hook subprocess; those
      // would redirect our sibling git ops onto the work repo. Clear them (same guard
      // as the top of every coord temp-repo test).
      "for (const k of ['GIT_DIR','GIT_WORK_TREE','GIT_INDEX_FILE','GIT_OBJECT_DIRECTORY','GIT_COMMON_DIR','GIT_NAMESPACE','GIT_PREFIX']) delete process.env[k];",
      // coord-git-repo-selector-waiver: child-script SOURCE TEXT for a temp sibling clone; the
      // script deletes every GIT_* repo selector above before these spawns (moved verbatim from
      // move-plan.test.mjs by plan 4567).
      'const origin = process.argv[2];',
      "const sib = mkdtempSync(join(tmpdir(), 'moveplan-sib-'));",
      "execFileSync('git', ['clone', '-q', origin, sib]);",
      "execFileSync('git', ['-C', sib, 'config', 'user.email', 'sib@t.t']);",
      "execFileSync('git', ['-C', sib, 'config', 'user.name', 'sib']);",
      `writeFileSync(join(sib, ${JSON.stringify(sibRel)}), ${JSON.stringify(sibContent)});`,
      `execFileSync('git', ['-C', sib, 'add', ${JSON.stringify(sibRel)}]);`,
      "execFileSync('git', ['-C', sib, 'commit', '-qm', 'sibling advance']);",
      "execFileSync('git', ['-C', sib, 'push', '-q', 'origin', 'master']);",
      // coord-git-repo-selector-waiver: same child script as above (plan 4567).
      'rmSync(sib, { recursive: true, force: true });',
      '',
    ].join('\n'),
  );
  // POSIX sh hook (git-for-Windows runs hooks through its bundled sh). Bake absolute,
  // forward-slashed paths + the node binary so it needs nothing from PATH.
  writeFileSync(
    join(hooksDir, 'pre-push'),
    [
      '#!/bin/sh',
      `if [ ! -f '${posix(sentinel)}' ]; then`,
      `  : > '${posix(sentinel)}'`,
      `  '${posix(process.execPath)}' '${posix(fixture)}' '${posix(origin)}' || exit 1`,
      'fi',
      'exit 0',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
}

// plan 2892 review round 2 (CONFIRMED): when the anchor is the LAST line of an
// unterminated body, `content.indexOf('\n', idx)` returns -1 and the old
// `slice(0, bannerEnd + 1)` collapsed to slice(0, 0) — the ENTIRE body was discarded and
// the Blocked-by header landed at offset zero. Both anchor branches had the arithmetic.

// ── plan 4357: a waiting-blocked/ Blocked-by must name a real blocking PLAN ──────────────────
export const BLOCKER_PLANS = [
  'docs/superpowers/plans/ready/050-Infra-foo.md',
  'docs/superpowers/plans/archive/4345-Infra-fix.md',
];

// plan 3960 cluster-6 review fix: assertBlockedByOk (and rewriteBlockedByHeader,
// stampClaimInProgress's TERMINAL_PARK_TARGETS sibling logic) used to detect a "waiting" target
// with a literal `/^waiting-/` STRING-PREFIX test — so a coord.config.json renaming a waiting
// lane to a folder that does not happen to start with "waiting-" (nothing in coord-config.mjs's
// lane validation requires that spelling) would silently stop requiring --blocked-by for that
// lane, even though it is still, in every other sense (coord-config.mjs's `lanes.waitingBlocked`
// role), a waiting lane. Reading the configured lane ROLES instead of the string prefix closes
// that gap. Proven with a REAL isolated repo (a fresh module graph, per the plan-3960 T3 test's
// own precedent) whose coord.config.json renames `lanes.waitingBlocked` to "frozen" — a name
// that does NOT start with "waiting-".

// plan 1371 (D5): `drafting/` is retired from the taxonomy WHOLE — replaced by
// `pending-approval/` as the sanctioned resting spot for a fresh mint (D1/D2/D4).
// VALID_TARGETS is derived from STATUS_ORDER (build-index-lib.mjs), so this pins the
// swap at the move-plan surface: the new name is a legal move target, the old one isn't.

// plan 1426: parked/ is a legal move target/source (a plain, reversible freeze) even
// though it is NOT a STATUS_ORDER member — VALID_TARGETS adds it explicitly alongside
// archive.

// End-to-end smoke (plan 1371): the CLI itself rejects `drafting` with the same message
// shape as any other unknown target, naming pending-approval among the valid options.

// Task 1 (plan 486) — the half-applied-rename regression. A move into a waiting-*
// target WITHOUT --blocked-by must fail BEFORE any filesystem mutation, leaving a
// clean working tree. On the pre-fix code the `git mv` ran first and the throw from
// the header rewrite was uncaught, stranding a staged rename (and breaking the retry
// with "already in <target>/"). Bit 4 sessions / 5 plans on 2026-06-08/09.

// Done-criterion (plan 486): a NORMAL move with a valid --blocked-by still works
// end-to-end — mv → Blocked-by header → build-index → commit → push — and leaves a
// clean tree. Runs the COPIED tool tree so the spawned build-index touches the temp
// repo, not the real one.

// plan 1362 (D2) — a promotion auto-stamps the FABLE- filename segment as PART of the
// SAME `git mv` when the plan's frontmatter already carries execModel: fable but the
// filename doesn't (a legacy plan, or one whose spec-pass ran post-mint) — never a
// separate follow-up commit (E2).

// Plan 3656: the Tier-0 backfill stamps whatever lane scripts/exec-model-default.json
// names, so the promotion's filename segment (none for `claude`, `SOL-` for
// `sol`) is derived from that toggle. The rename-in-the-same-commit property
// this test guards still matters for the explicit-FABLE case below.

// plan 4202: a real specReview sha stamped with specReviewBy: undeclared must refuse the
// SAME as a bare stub would — a spec-pass of unknown provenance cannot be drained. Nothing
// may land in ready/ on origin, and no rename/mutation may survive the refusal.

// Task 3 (plan 486) belt-and-suspenders: a downstream failure AFTER the `git mv`
// (here build-index throws because docs/INDEX.md is missing) must STILL roll the
// tree back clean — exercises the committed=false branch of the path-scoped
// rollback, the case the old push-only catch never covered.

// plan 492 / 995. The plan-492 scenario — an UNCOMMITTED edit in MAIN's working tree carried
// through `git mv` and lost on a non-ff rollback — is STRUCTURALLY ELIMINATED by plan-995
// isolation: the standalone move now runs in the disposable coord-checkout (a fresh reset of
// origin/master), so it never reads MAIN's working tree, and an uncommitted MAIN edit simply
// isn't part of the move. What still matters, and is exercised here, is that the non-ff RETRY
// itself is correct: a forced single non-ff during the push must roll the coord-checkout back
// cleanly and the retry must re-land the move on origin. The one-shot pre-push hook lives in the
// shared .git/hooks, so it fires on the coord-checkout's push too.

// ───────────────────────── plan 619: body-state-sync ─────────────────────────

// ── assertTripConditionOk (pure) ─────────────────────────────────────────────

// ── assertUnblockOk (pure) ───────────────────────────────────────────────────

// plan 1065: cost is never an operator hold. assertUnblockOk rejects a `cost` value
// arriving as either a --unblock flag or an existing body frontmatter, pointing to ready/.

// ── plan 1260: a ready/ target must carry a parseable Cost forecast banner ────

// ── plan 1292: a ready/ target must have cleared spec-pass (stage/specReview gate) ──

// plan 4202: assertSpecReviewOk delegates to the shared specReviewGateError, which now also
// refuses a real specReview sha stamped with specReviewBy: undeclared — a spec-pass of
// unknown provenance must not promote to ready/ any more than a bare stub can.

// ── plan 1292 bugfix: assertSpecReviewOk now delegates to the shared
// specReviewGateError, which is case-insensitive on `stage` and strips a
// trailing YAML comment off `specReview` before checking it's non-empty.

// ── plan 2943: the evidence-floor promotion gate ──────────────────────────────
// plan 4071 T2/D1/D2: the gated-category list moved from the module-level
// EVIDENCE_GATED_CATEGORIES literal to coord.config.json's planCategories.evidenceGated, and
// assertEvidenceFloorOk now takes it as a PARAMETER (default `[]` — D1: empty means no category
// is gated). Every call below that means to exercise the REAL gate threads VETAPP_PLAN_CATEGORIES
// .evidenceGated through explicitly; the byte-identity of that list against the taxonomy is
// pinned in build-index-lib.test.mjs (the leaf module that now owns assertEvidenceFloorOk).

// plan 4071 D1: an OMITTED evidenceGatedCategories degrades to `[]` — "no category is gated" —
// never "reject everything". Kept distinct from the unit test in build-index-lib.test.mjs (that
// one pins the leaf function's default in isolation; this one pins that move-plan.mjs's
// re-exported reference behaves identically).

// End-to-end: the real CLI wires assertEvidenceFloorOk into the ready/ promotion path.
export const LATENT_PIPE_BODY = [
  '---',
  'summary: Test plan for the evidence-floor gate',
  'stage: specced',
  'specReview: exempt-mechanical',
  'evidence: latent',
  '---',
  '',
  sw('> 🟩 **SEED-WRITE: no**'),
  '> 💰 **Cost forecast:** $0 — no LLM spend.',
  '',
  '**Status:** ⏸ WAITING-BLOCKED — parked 2026-08-06.',
  '',
  '**Blocked-by:** an unrelated dependency',
  '',
  '# 050-Pipe-foo',
  '',
  'Body.',
  '',
].join('\n');

// ── plan 2973: cloudExec-unstamped WARN at the ready/ entry point ────────────
// DEFAULT_PLAN_BODY carries no `cloudExec:` key, so the plain-happy-path promotion
// above already exercises the warn case incidentally; these tests pin the warning
// TEXT and the silent case explicitly, and prove the promotion outcome is IDENTICAL
// either way (never a refusal, never a changed exit code).

// ── waiting-trip without a trip-condition → fail-fast, CLEAN tree ─────────────
// The plan-486 fail-before-`git mv` discipline, extended to the body-dependent
// trip-condition gate: a waiting-trip move whose body has no trip-condition must
// exit non-zero and leave the working tree untouched (no half-applied rename).

// ── waiting-operator without unblock → fail-fast, CLEAN tree ──────────────────

// ── plan 1065: cost is never a blocker — `waiting-operator --unblock cost` → ready/ ──
// An explicit `--unblock cost` into waiting-operator/ is auto-routed to ready/ (the
// drain gates spend, so a cost-gated plan is safe there). It lands as a normal promotion
// — no --blocked-by required, Status restamped READY — and prints a routing notice.

// plan 1260 (review finding 1): the `--unblock cost` → ready/ reroute (plan 1065) collides
// with the new banner gate when the plan is BANNERLESS. The reroute must NOT silently land a
// bannerless plan in ready/; it is refused, the notice flags the banner requirement (coherent,
// not self-contradicting), and the plan stays put.

// ── waiting-operator WITH --unblock decision → sets the frontmatter + moves ──

// ── promotion from waiting-blocked → ready drops stale Blocked-by + restamps Status

// ── plan 4324: the blockedBy/blockedReason frontmatter mirror rides every move ──

// ── plan 1022/1371: release a stub to the orchestrator (pending-approval → ready) ──
// The documented release valve — a fresh mint lands in pending-approval/ (not auto-
// drainable); `move-plan <id> ready` hands it to the autonomous drain. A promotion
// (non-waiting target): drops no blocker, restamps Status to a READY promotion from
// pending-approval.

// ── plan 1260: a bannerless promotion into ready/ is refused end-to-end, clean tree ──
// The whole point of the plan: catch the missing banner AT PROMOTION TIME (so the promoter
// fixes it), not at the next unrelated session's push (where lint-plan-cost-forecast blocks
// repo-wide). Fail-fast in the producer BEFORE the `git mv`, so the plan stays put on origin.

// ── plan 3975 (T2b): move-plan <id> pending-approval --respec "<reason>" ──
// The sanctioned way to send a SPECCED plan back to pending-approval/ for a fresh
// spec-pass — withdraws stage: specced + specReview + specReviewBy and rewrites the
// Status line to the stub form, in ONE write/commit. Without --respec, the existing
// plan-1371 D7 refusal (a specced plan may not rest in pending-approval/) still stands.
export const SPECCED_BODY = [
  '---',
  'summary: A specced plan that needs a fresh look',
  'stage: specced',
  'specReview: abc123def456',
  'specReviewBy: fable-5.1/medium',
  '---',
  '',
  sw('> 🟩 **SEED-WRITE: no**'),
  '> 💰 **Cost forecast:** $0 — no LLM spend.',
  '',
  '**Status:** 📋 READY — re-filed pending-approval→ready 2026-09-01.',
  '',
  '# 050-Infra-foo',
  '',
  'Body.',
  '',
].join('\n');

// ── --no-push standalone is rejected (would be silently discarded, plan 995) ──
// A standalone move (COORD_MAIN_DIR unset, as runMovePlan spawns it) runs in the disposable
// coord-checkout, so a committed-but-unpushed move would be wiped by the next coord op's
// reset --hard. The wrapper fails fast instead of losing the move.

// ── archive flips Status → ✅ COMPLETED and drops a LAND_BLOCKED parking note ──

// ── --dry reports the planned body rewrite per target (plan 619) ──────────────

// plan 2587 review finding (CONFIRMED): the --dry preview for a ready/ promotion used to
// hardcode `📋 READY` while the real write goes through the now stage-aware
// stampPromotedStatus, so a `stage: stub` + `specReview: exempt-mechanical` promotion — a
// combination assertSpecReviewOk legitimately permits — was PREVIEWED as READY and then
// WRITTEN as STUB. Both branches now read the same shared statusTokenForStage helper.

// ── parked/ (plan 1426): a PLAIN move — body untouched, none of archive's terminal
// treatment (no ✅-COMPLETED stamp, no dropped Blocked-by) ─────────────────────────

// ── plan 1452: the target status folder may not exist on disk at all — git cannot
// track an empty directory, so a lane that has never held a file (a fresh sibling's
// parked/, a sibling with zero archived plans) is simply absent from a fresh
// checkout, and `git mv` does NOT create the destination directory for you. Delete
// the target folder from the tracked tree first (simulating that never-yet-populated
// lane) and confirm the move still succeeds — move-plan must mkdir it before the mv.

// Un-parking (parked → any lane) must work as a NORMAL move — driven by the TARGET,
// not the source folder, so a promotion out of parked/ gets the ordinary promotion
// stamp exactly like a promotion out of ready/ or waiting-*/.

// ───────────────────── plan 926: in-process INDEX regen + post-move heal ───────
// move-plan now regenerates docs/INDEX.md IN-PROCESS (no spawned `node build-index.mjs`) and
// runs healIndexDrift after every pushed move. The "clobber lands in the regen→commit window"
// case can't be reproduced deterministically here: the only injectable hook (pre-commit) fires
// AFTER git has already snapshotted the working-tree pathspec content for an `--only` commit, so
// a hook-driven clobber arrives too late to corrupt the commit. The heal's drift-correction path
// (where it actually does work) is driven deterministically in claim-plan.test.mjs against a
// PRE-COMMITTED drift via the healIndexDriftAfterMove wrapper (= the same healIndexDrift). Here
// we lock move-plan's own contract: the in-process regen commits a CONSISTENT INDEX, and the
// post-move heal is a ZERO-commit no-op on that clean path (no redundant heal commit).

// ── plan 2034: waiting-grill/ — the batched operator-grilling lane ───────────

// Entry guard (R3a): presence + substance of `## Grill questions`, never a
// machine-parse of question structure.

// Exit guard (R4b): keyed on plan CONTENT, not the origin folder.
export const QUESTIONS = '## Grill questions\n\n1. Tombstone or keep? Recommend: tombstone.\n';

// 2034 review, finding [1] — the intermediate-hop bypass. The guard used to key on
// (fromStatus === 'waiting-grill' && target === 'ready'), so parking in waiting-grill/,
// hopping to a deliberately-unguarded lane, then promoting from THERE slipped an
// unanswered plan into ready/ and thence to the drain. Content-keyed, the origin folder
// is irrelevant and every hop is closed.

// R3b e2e: --blocked-by is optional for waiting-grill — an omitted flag is filled with
// the standard reason (never refused), and the entry guard admits the questions-bearing
// body. Runs the COPIED tool tree end-to-end like the waiting-trip happy path above.
export const GRILL_PLAN_BODY = [
  '---',
  'summary: Test plan for the waiting-grill happy path',
  '---',
  '',
  sw('> 🟩 **SEED-WRITE: no**'),
  '> 💰 **Cost forecast:** $0 — no LLM spend.',
  '',
  '**Status:** 📋 READY — opened 2026-06-01.',
  '',
  '# 050-Infra-foo',
  '',
  'Body.',
  '',
  '## Grill questions',
  '',
  '1. `[axis: product]` Tombstone or keep? Recommend: tombstone (no online presence).',
  '',
].join('\n');

// ── plan 4069: axis tags on both park moves ──────────────────────────────────

// Review round 2 (R2-9, key 79 efficiency): the axis vocabulary was extracted into the
// zero-import leaf module scripts/coord/axis-tags.mjs; move-plan.mjs imports and RE-EXPORTS it under
// the same names so every existing consumer keeps working unchanged. Prove the re-export
// actually resolves to the SAME bindings the leaf module exports (identity, not just equal
// shape) — a re-export that silently forked into a second copy would defeat the whole point.

// ── plan 4069 session decision S1 ─────────────────────────────────────────────
// Structured, numbered-list-only contract — replaces the deleted prose-inference
// (ENTRY_OPENER_RX/ENTRY_MARKER_RX/STALE_GRILL_ITEM_RX) the fix-round-1/round-3 tests above used
// to exercise. The fix-round tests that asserted the DELETED behaviour (round 1 findings B/C,
// round 3 items 8/9/10/13) are removed rather than left stale — their scenarios are re-tested
// below under the new contract, several with the OPPOSITE verdict (S1's whole point: prose is no
// longer read for structure or status).

// e2e: a question with no [axis: …] marker refuses the waiting-grill/ entry, clean tree.

// e2e: plan 4069 session decision S1 — a structurally malformed (non-numbered-list) "## Grill
// questions" section refuses the waiting-grill/ entry via the real CLI, clean tree.

// e2e: waiting-operator/ --blocked-by without an axis tag is refused.

// e2e: a duplicate re-park (identical questions section, whitespace aside) is refused and
// names the previous park's commit.

// A CHANGED questions section, by contrast, parks normally even on a repeat visit.

// R3a e2e: a questionless body is refused BEFORE any filesystem mutation — same
// clean-tree guarantee as the blocked-by fail-fast (plan 486 discipline).

// R4b e2e: the exit guard blocks waiting-grill → ready until rulings exist; the
// unguarded exits (e.g. → pending-approval) pass without them.
export const GRILL_PARKED_BODY = GRILL_PLAN_BODY.replace(
  '**Status:** 📋 READY — opened 2026-06-01.',
  '**Status:** ⏸ WAITING-GRILL — parked 2026-07-19.\n\n**Blocked-by:** operator grilling — see ## Grill questions',
);

// 2034 review finding [1], end-to-end: a plan that LEFT waiting-grill/ through an
// unguarded exit still cannot be promoted to ready/ with its questions unanswered.
// Seeded directly in waiting-blocked/ — the folder the hop lands in — so the CLI
// exercises exactly the post-hop promotion the folder-pair guard used to wave through.

// The same hop, once the rulings exist, promotes normally — the guard gates on the
// answers, never on which folder the plan happens to sit in.

// --- plan 2082: board-row path sync + claim-holder guard ---------------------

export const BOARD_HEADER = [
  '# Active worktrees',
  '',
  '<!-- BOARD-START -->',
  '',
  '| Worktree | Branch tip | State | Plan / claim | Last touched | Resume |',
  '| --- | --- | --- | --- | --- | --- |',
];
export const boardWith = (...rows) =>
  [...BOARD_HEADER, ...rows, '', '<!-- BOARD-END -->', ''].join('\n');

// Round-3 review fix (finding e91eef): claimHolderError is now parameterized so
// stamp-lib.mjs's combined stamp+move form can reuse it instead of keeping its own
// hand-duplicated copy (the retired combinedMoveClaimHolderError) — `tool` swaps the
// "move-plan:" brand, `hasForceOverride` drops the "--force is the sanctioned way
// through" tail for a caller with no override flag of its own, and `guidance` swaps the
// whole remediation sentence. Defaults (no options beyond basename) must stay
// byte-identical to the pre-fix standalone wording — pinned by the test just above.

// Round-3 review fix (findings f4c9b3/12ef2c/06453e): the ref text names whichever
// namespace `status.ref` says the claim actually sits in (as readClaimHolderStatus sets
// it), never a hardcoded guess of either namespace — the `?? claimRef(...)` fallback only
// applies when a caller's status fixture omits `ref` entirely (every OTHER test in this
// file, all pre-dating this field).

// Push a parentless claim commit for plan 050 to the temp origin, mirroring
// claim-plan's acquireRef (empty tree + message-as-holder-record). Plan 5364: into the live
// branch-shaped namespace (the retired `refs/claims/*` namespace is no longer read).
export function pushTestClaim(repo, sessionUuid) {
  const msg = [
    'claim plan=050',
    `session=${sessionUuid}`,
    'host=test-host',
    'iso=2026-07-19T00:00:00.000Z',
  ].join('\n');
  // The empty-tree object id is a git constant, always resolvable without mktree.
  const sha = repo.g('commit-tree', '4b825dc642cb6eb9a060e54bf8d69288fbee4904', '-m', msg).trim();
  repo.g('push', '-q', 'origin', `${sha}:${claimRef('050')}`);
}

// Like runMovePlan but with an env override, so the claim-guard tests can pin
// CLAUDE_CODE_SESSION_ID deterministically regardless of the harness environment.
export function runMovePlanEnv(dir, args, scriptPath, envOverride) {
  const env = { ...process.env };
  for (const name of [
    'COORD_SESSION_ID',
    'CLAUDE_CODE_SESSION_ID',
    'CODEX_SESSION_ID',
    'CODEX_THREAD_ID',
    'GROK_SESSION_ID',
  ])
    delete env[name];
  const r = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...env, ...envOverride },
  });
  return { code: r.status ?? 1, stdout: r.stdout || '', stderr: r.stderr || '' };
}

// Round-3 review fix (finding 06453e): the companion case — a SELF-held claim actually
// sitting in the LIVE branch-shaped namespace must be named as such in the advisory
// note, never the retired refs/claims/<id> spelling. Byte-identical to the test above
// except for pushTestClaimNew.

// ── Category subfolders (plan 2678) ────────────────────────────────────────
// A move target may name an optional one-level category folder — `move-plan 050
// parked/denmark` — purely so related plans clump in the operator's explorer. The
// STATUS (segment 0) still drives every gate, stamp and board-row state.

// Without these three, an illegal target would be CREATED as a folder on master by the
// `git mv` (ensureMvDestDir mkdirs recursively) and only caught later by the pre-push
// corpus lint — after the move had already landed.

// statusOf answers "which lifecycle state", statusPathOf answers "which directory" —
// conflating them made `ready/` → `ready/infra/` look like a no-op move and refuse.

// The board ref must name the file an operator can actually open — and lint-board's
// BOARD_SUBFOLDER_DRIFT compares that ref against the real on-disk location, so a
// status-only rewrite here would immediately fail the next push's board lint.

// End-to-end: the plan lands in the nested folder on origin AND docs/INDEX.md's bullet
// names the real path — the two surfaces that silently dropped a nested plan before.

// Re-clumping INSIDE one status (`ready/` → `ready/infra/`) is a legitimate move; the
// pre-2678 status-only comparison refused it as "already in ready/".

// The CLI must refuse an illegal target BEFORE the irreversible git mv, and say why.

// ── plan 2719: the sanctioned slug-rename path ────────────────────────────────
// Folded into this file rather than a new rename-plan.test.mjs (the scripts test rule's
// default): --rename is a flag on move-plan, not a new module, so this IS its name-paired
// suite. Pure-verdict tests first, then the end-to-end + refusal paths.

// The slug charset is the SHARED one (claim-plan-lib's SLUG_CHARSET_RX), deliberately
// permissive: ~20 live plans carry camelCase code identifiers in the slug, so a
// lowercase-kebab hard rule would refuse names the corpus proves are wanted.

// The country token and the Pipe stage token are SOFT — neither is machine-verifiable as
// a rule (only a human knows a plan's country scope; the stage rule is widely unenforced),
// and a hard gate would refuse renames that FIX one convention while tripping the other.

// The rename claim gate is STRICTER than the plan-2082 holder guard: ANY held claim
// refuses, self-held included, and --force does NOT waive it — a claim means a live
// worktree/branch/queue slug keyed on this basename, which a rename would orphan.

// A pure rename must not become a retroactive lane audit: the entry gates belong to a
// lane the plan is not entering. A ready/ plan with no cost banner is still renameable.

// ── plan 2719 review fixes ────────────────────────────────────────────────────
// One case per confirmed finding, so a regression re-breaks a named test.

// Anchored on the frontmatter FENCES, matching the two existing inline FABLE_BODY fixtures
// (plan 2719 fix-pass re-review, finding [4]) — a bare `summary:` match would silently no-op
// if DEFAULT_PLAN_BODY's frontmatter is ever reshaped, quietly degrading the fable-rename
// regression tests below into tests of a NON-fable plan that still pass. The assertion makes
// that failure loud instead of invisible.
export const FABLE_PLAN_BODY = DEFAULT_PLAN_BODY.replace(
  '---\nsummary: Test plan for the move-plan happy path\n---',
  '---\nsummary: Test plan for the move-plan happy path\nexecModel: fable\n---',
);
assert.match(FABLE_PLAN_BODY, /^execModel: fable$/m, 'FABLE_PLAN_BODY fixture must be fable');

// plan 3341 fix: the `sol` twin of FABLE_PLAN_BODY, for the parity tests below proving
// the rename-refusal messages name the ACTUAL lane instead of assuming "fable".
export const SOL_PLAN_BODY = DEFAULT_PLAN_BODY.replace(
  '---\nsummary: Test plan for the move-plan happy path\n---',
  '---\nsummary: Test plan for the move-plan happy path\nexecModel: sol\n---',
);
assert.match(SOL_PLAN_BODY, /^execModel: sol$/m, 'SOL_PLAN_BODY fixture must be sol');

// [0] The FABLE- auto-stamp used to silently rewrite the operator's validated name.

// Legacy lane markers remain valid in the rename grammar.

// ── plan 3341 fix: the SOL- lane parity of the three FABLE- tests directly above ──
// Proves the reader grammar (RENAME_BASENAME_RX) accepts a SOL- basename end-to-end, and
// that the refusal messages name the plan's ACTUAL lane/marker instead of the pre-fix
// hardcoded "fable"/"FABLE-" — which used to be simply WRONG for a sol plan.

// [2] The dropped `/^(\d{3,})/` fallback: a dateless legacy basename has NO plan id, and
// reading its YEAR as one probed an unrelated plan's claim ref.

// [3] The self-held advisory promised "the move proceeds" one line before the rename gate
// fatally refused the same claim.

// [6] One holder-identity string, shared by both claim gates.

// [9] The rename gate can never accept a basename the canonical PLAN_FILENAME_RX rejects.

// ── plan 4136 E4: the lock-free preflight refuses a validation-only failure WITHOUT ever
// acquiring the coord-write lock. Lock evidence is the coord-op-journal's 'start' lines
// (journalCoordOp, coord-git.mjs — written on every real withCoordLock acquisition); asserted by COUNT rather than presence/absence of the file itself, since an
// absent journal and a present-but-unchanged one are both "no new lock taken". ────────────
export function startJournalCount(dir) {
  return readCoordOpJournal(dir).filter((e) => e.phase === 'start').length;
}

// plan 4249: move-plan's master push is verified against origin. The push is redirected
// (remote.origin.pushurl) to a decoy clone, so git reports success while ORIGIN never receives
// the move — the move must fail loudly, never report "pushed".

// plan 4534: only the waiting-blocked ready route is a prerequisite release.

// ── plan 4514: the board projection of a move's destination ─────────────────
// Frozen targets (archive/parked) REMOVE the moved plan's row (stripping only its ref
// from a row that also names another plan); waiting targets repath and turn 🔄 ACTIVE
// into ⏸ PAUSED, refusing a mixed-plan ACTIVE row rather than pausing another plan.

export const FOO_ACTIVE =
  '| 050-Infra-foo | `abc` | 🔄 ACTIVE | `ready/050-Infra-foo.md` · session 1946 · host=`H` | 2026-07-19 17:55 | resume here |';
export const BAR_ACTIVE =
  '| 051-Infra-bar | `def` | 🔄 ACTIVE | `in-progress/051-Infra-bar.md` · session 1947 | 2026-07-19 17:56 | — |';
export const MIXED_ACTIVE =
  '| 050-Infra-foo | `abc` | 🔄 ACTIVE | `ready/050-Infra-foo.md` · `ready/051-Infra-blocker.md` · session 9 | 2026-07-19 | — |';
export const reconcile = (content, mode, target, newBasename = '050-Infra-foo.md') =>
  reconcileBoardForMove(content, { oldBasename: '050-Infra-foo.md', newBasename, target, mode });

// Isolated-repo helpers: seed the legacy root board (config-less repo → handoff-board.md),
// and inspect the published ORIGIN board, independently of the local checkout.
export function seedBoard(repo, content) {
  writeFileSync(join(repo.dir, 'handoff-board.md'), content);
  repo.g('add', 'handoff-board.md');
  repo.g('commit', '-qm', 'seed board');
  repo.g('push', '-q', 'origin', 'master');
}
export function originBoard(repo) {
  repo.g('fetch', '-q', 'origin', 'master');
  const board = repo.g('show', 'origin/master:handoff-board.md');
  return board;
}

// The existing isolated-plan-repo helper is injected by each test file so this non-test module
// stays within scripts/ and does not import from scripts/test-helpers/.
export function createMovePlanTestSupport({ isolatedRepoFactory, runTool }) {
  const makeIsolatedRepo = isolatedRepoFactory({
    prefix: 'moveplan-iso',
    basename: '050-Infra-foo.md',
    body: DEFAULT_PLAN_BODY,
    tools: { movePlan: 'move-plan.mjs' },
  });
  const makeRepoWithPlan = () => makeIsolatedRepo({ body: MINIMAL_PLAN_BODY });
  function runMovePlan(dir, args, scriptPath = MOVE_PLAN) {
    return runTool(dir, args, scriptPath);
  }
  return { makeRepoWithPlan, runMovePlan, makeIsolatedRepo };
}
