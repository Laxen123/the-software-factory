// Legacy category-input compatibility and frontmatter defaults for executor lanes.
// Plan 5395: lane stamps never rename a plan or an execution branch.
import { LANE_SEGMENTS } from './plan-lane-segments.mjs';
import {
  readFrontmatterScalar,
  upsertFrontmatterKey,
  IN_PROGRESS_FOLDER,
  ARCHIVE_FOLDER,
} from './build-index-lib.mjs';
import { execModelDefaultLane } from './exec-model-default-lib.mjs';
const fatal = (msg) => Object.assign(new Error(msg), { fatal: true });

// The marker row (legacy or not) that a raw `--category` value bakes in, or undefined. Checked
// against a synthetic 3-digit-id basename so it can never drift from the exact shape the pre-push
// lint flags on the real minted filename.
function segmentRowForCategory(category) {
  return LANE_SEGMENTS.find(({ test }) => test(`000-${category}-x.md`));
}

export function categoryCarriesFableSegment(category) {
  return segmentRowForCategory(category)?.legacy === true;
}

export function categoryCarriesSolSegment(category) {
  // The one WRITABLE (non-legacy) segment row is the sol lane's; read off the row, no lane literal.
  return segmentRowForCategory(category)?.legacy === false;
}

export function stripFableSegment(category) {
  return categoryCarriesFableSegment(category) ? category.slice('FABLE-'.length) : category;
}

export function stripSolSegment(category) {
  return categoryCarriesSolSegment(category) ? category.slice('SOL-'.length) : category;
}

export function stripExecModelSegment(category) {
  const row = segmentRowForCategory(category);
  return row ? category.slice(row.marker.length) : category;
}

export function ensureExecModelForCategory(content, category) {
  const row = segmentRowForCategory(category);
  // The row's lane is canonical (a legacy `FABLE-` category back-fills `claude`, never `fable`).
  if (row) return upsertFrontmatterKey(content, 'execModel', row.lane, { keepExisting: true });
  return content; // no recognized marker segment in `category` — nothing to back-fill
}

// The lane the Tier-0 `exempt-mechanical` backfill below stamps — the ONE
// script-enforced execModel default in this repo.
//
// It is READ FROM CONFIG, never written here (plan 3656). Operator ruling 2026-09-03,
// verbatim: "I'd also like for the flip to be faster. It shouldn't be a plan and
// reviews, and it should just be a toggle somewhere." A literal in this file made every
// flip a `scripts/**` diff, which triggers the mandatory code review, on top of a
// six-surface prose rewrite; plans 3461 and 3617 each paid a full plan + review + land
// cycle for a one-word preference. The value now lives in
// `scripts/exec-model-default.json`, so a flip is a config-only, review-exempt edit:
//   node scripts/exec-model-default.mjs set <lane> --reason "<operator verbatim>"
//
// Resolved at module load, not per call: a mid-process change to the toggle would mean
// two plans stamped in one run could disagree, and the read is the cheapest possible.
// A malformed or unknown-lane toggle THROWS here rather than falling back — see
// exec-model-default-lib.mjs for why a fallback would resurrect the second, invisible
// statement of the default this plan exists to delete.
//
// The LANE gate and the DEFAULT are still two different things: whatever this names, a
// plan that already carries `execModel: sol` stays drain-claimable and executes per
// `coord/skills/pickup-plan/SKILL.md` § 8.7. History of the value itself (2026-08-20
// lane minted, 2026-08-26 Sol default, 2026-09-01 suspended, 2026-09-03 restored) is
// in `docs/coord/plan-lanes.md` § Executor lanes and model allocation; the CURRENT value is only
// ever in the JSON.
export const EXEMPT_MECHANICAL_DEFAULT_LANE = execModelDefaultLane();

// Tier-0 plans deliberately skip spec-pass by carrying `specReview:
// exempt-mechanical`, so they also skip the litmus that elects a lane. Leaving the
// value absent is not neutral: canonicalExecLane reads an absent execModel as claude, so an
// unstamped Tier-0 plan is ALREADY treated as claude by every consumer — writing the
// stamp explicitly (always the toggle's CANONICAL lane, claude|sol) makes that reading visible
// on the plan itself instead of implicit in a fallback. Both writers that can place
// one of these plans directly into ready/ call this helper before they compute or
// verify the filename, so the stamp and the (now segment-less) basename stay in the
// same commit. `keepExisting` is structural precedence: an explicit lane — including
// the FABLE-/SOL- category backfill applied first by next-plan-id — always wins, so
// an operator who wants a specific Tier-0 plan on Sol still just says so.
export function ensureExecModelForExemptMechanical(content) {
  const specReview = readFrontmatterScalar(content, 'specReview');
  if (specReview === '' || specReview.toLowerCase() !== 'exempt-mechanical') return content;
  return upsertFrontmatterKey(content, 'execModel', EXEMPT_MECHANICAL_DEFAULT_LANE, {
    keepExisting: true,
  });
}

// A lane cannot change under an active executor.
export function assertStampableStatus(status, basename, tool = 'stamp-exec-model') {
  if (status === IN_PROGRESS_FOLDER)
    throw fatal(
      `${tool}: refusing to stamp ${basename} — it is in-progress/. A lane flip under a live worktree would desync the drain's dispatch. Stamp BEFORE pickup (pending-approval/, ready/, or a waiting-*/ folder) instead.`,
    );
  if (status === ARCHIVE_FOLDER)
    throw fatal(
      `${tool}: refusing to stamp ${basename} — it is archive/ (closed). ` +
        `Nothing to route on a completed plan.`,
    );
}
