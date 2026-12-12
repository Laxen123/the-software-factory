import { currentPlanIo } from './plan-store-ref.mjs';
import { PLAN_READER_ROOT } from './plan-reader-io.mjs';
import { mutateBoardMetadata } from './board-view.mjs';
// scripts/board.mjs
// Atomic owner of handoff-board.md mutations. One invocation = one
// read→mutate-one-row→stage-one-file→commit→push→retry cycle, run from the
// resolved main worktree ($MAIN) on master. Eliminates the held-edit window
// that caused the shared-index race class (see plan 205 / spec 2026-05-28).
//
// Usage:
//   node scripts/board.mjs claim <slug> --state ACTIVE --plan-claim "<cell text>" --touched "<date>" [--tip <sha>] [--resume "<text>"]
//   node scripts/board.mjs set-state <slug> <STATE|alias> [--expect-holder <claim sha>]
//   node scripts/board.mjs update <slug> [--tip <sha>] [--plan-claim "<text>"] [--touched "<date>"] [--resume "<text>"] [--state <STATE>]
//   node scripts/board.mjs remove <slug> [<slug>...]   # multi-slug: ONE commit, tolerant of any subset already absent (plan 1364 Ship 3)
//   node scripts/board.mjs get <slug>            # read-only, prints the row
//   node scripts/board.mjs list                  # read-only, prints all rows
//   node scripts/board.mjs landing-held [--except <slug>] [--strict]   # exit 0 if a plan's claim is LANDING
//   node scripts/board.mjs landing-age <slug>    # read-only: minutes since the claim went LANDING (exit 0); not LANDING → exit 1
//
// The CALLER composes rich cell prose (plan-claim / resume); board.mjs only places it.
//
// plan 5741 task 4: ACTIVE / PAUSED / LANDING (and IN-PROGRESS, which is ACTIVE on the claim) are
// the plan's SESSION STATE and live on its claim ref as `state` events (ref-lease setClaimState),
// not in the board row. `set-state` / `update --state` / `claim --state` with one of those
// states append the event to every plan the slug names (a `batch-…` slug names each member
// claim) and leave the row's State cell alone; the board projection (board-view) renders the
// state from the claim. DONE-ON-BRANCH / SUPERSEDED are row markers and still write the row.
// `--expect-holder <sha>` names the claim the caller judged (one plan only): the event is refused
// when another claim holds the plan now.

import { pathToFileURL } from 'node:url';
import { resolveMain } from './coord-git.mjs';
import { parseFlags } from './parse-flags.mjs';
import { loadCoordConfig } from './coord-config.mjs';
import {
  batchMembersFromClaims,
  heldClaimsMap,
  readLease,
  setClaimState,
  claimState,
  claimStateAt,
} from './ref-lease.mjs';
import { isBatchSlug, planIdOf } from './claim-plan-lib.mjs';
import {
  setRowState,
  updateRow,
  upsertRow,
  removeRow,
  removeRows,
  splitBoard,
  findRowLineIndex,
  formatLandingHeldLine,
  ACTIVE_STATE,
  LANDING_STATE,
  PAUSED_STATE,
  IN_PROGRESS_STATE,
  DONE_ON_BRANCH_STATE,
  SUPERSEDED_STATE,
} from './board-lib.mjs';

export { parseArgs, withRetry } from './coord-git.mjs';

export const STATE_ALIASES = {
  ACTIVE: '🔄 ACTIVE',
  LANDING: LANDING_STATE,
  // plan 2394: from board-lib, not a literal — `claim-plan acquire --resume` now writes this
  // same demote state directly into its projection commit, so the two writers must agree
  // byte-for-byte on the rendered string.
  PAUSED: PAUSED_STATE,
  // plan 3814 review fix (F1): these three used to be inline literals — a hand-copied third
  // (fourth, fifth) definition of a rendered board-state string alongside board-lib.mjs's own
  // ACTIVE_STATE/PAUSED_STATE/LANDING_STATE, and the exact drift class those constants exist
  // to prevent. Pure de-duplication: byte-identical rendered strings, no behaviour change.
  'IN-PROGRESS': IN_PROGRESS_STATE,
  'DONE-ON-BRANCH': DONE_ON_BRANCH_STATE,
  SUPERSEDED: SUPERSEDED_STATE,
};

const READONLY = new Set(['get', 'list', 'landing-held', 'landing-age']);

// plan 5741 task 4: the rendered board states that are a claim's session state, and the claim
// value each one writes. IN-PROGRESS (the land's demote target) is ACTIVE on the claim.
export const CLAIM_STATE_OF = Object.freeze({
  [ACTIVE_STATE]: 'ACTIVE',
  [IN_PROGRESS_STATE]: 'ACTIVE',
  [PAUSED_STATE]: 'PAUSED',
  [LANDING_STATE]: 'LANDING',
});

// The plans a board slug names: every live member claim of a `batch-…` slug, else the slug's
// leading plan id (a bare id is its own slug). [] for a slug that names no plan.
export function planIdsForSlug(mainDir, slug, { batchMembersFn = batchMembersFromClaims } = {}) {
  if (isBatchSlug(slug)) return batchMembersFn(mainDir, slug);
  try {
    return [planIdOf(slug)];
  } catch {
    return [];
  }
}

// Write a session state onto the claims a slug names. LANDING is STRICT (it is the cross-session
// land signal a sibling's seed preflight checks): a slug that names no held plan, or a claim that
// changed under an `--expect-holder`, throws. A demote (ACTIVE / PAUSED) on a plan whose claim is
// already gone is a benign race and reports itself as such; a changed holder still throws.
export function applyClaimState(
  mainDir,
  slug,
  state,
  { expectSha = null, planIdsFn = planIdsForSlug, setState = setClaimState } = {},
) {
  const ids = planIdsFn(mainDir, slug);
  if (expectSha && ids.length !== 1) {
    throw new Error(`--expect-holder names one claim, but "${slug}" names ${ids.length} plans`);
  }
  if (!ids.length) {
    if (state === 'LANDING') throw new Error(`no plan claim for "${slug}" — cannot set LANDING`);
    return [];
  }
  return ids.map((planId) => {
    const r = setState(mainDir, { planId, state, expectSha });
    if (r.appended) return { planId, ...r };
    if (r.reason === 'released' && state !== 'LANDING') return { planId, ...r };
    const who = r.holder?.sha ? ` (claim ${r.holder.sha} holds it now)` : '';
    throw new Error(`plan ${planId}: claim ${r.reason}${who} — state ${state} not written`);
  });
}

// Every plan whose claim is LANDING now, as [{ planId, stateAt, claimSha, batch }], sorted by id.
export function landingClaims(mainDir, { heldFn = heldClaimsMap } = {}) {
  const held = heldFn(mainDir, { includePayload: true });
  return Object.entries(held)
    .filter(([, c]) => claimState(c) === 'LANDING')
    .map(([planId, c]) => ({
      planId,
      stateAt: claimStateAt(c),
      claimSha: c.sha,
      batch: c.fields?.batch ?? null,
    }))
    .sort((a, b) => Number(a.planId) - Number(b.planId));
}

// plan id → the plan file's basename (no .md) for the plans in in-progress/.
function inProgressSlugs(mainDir) {
  const io = currentPlanIo(mainDir);
  const dir = `${PLAN_READER_ROOT}/${loadCoordConfig(mainDir).lanes.inProgress}`;
  const out = new Map();
  for (const path of io.list(dir, { recursive: true })) {
    if (!path.endsWith('.md')) continue;
    const base = path.split('/').pop().replace(/\.md$/, '');
    try {
      out.set(planIdOf(base), base);
    } catch {
      /* a legacy date-slugged name carries no plan id */
    }
  }
  return out;
}

async function mainCore() {
  const { cmd, positionals, flags } = parseFlags(process.argv.slice(2), {
    label: 'board',
    subcommand: true,
    strict: {
      requireValues: true,
      usage: 'board.mjs <claim|set-state|update|remove|get|list|landing-held|landing-age> [args]',
      subcommands: {
        claim: {
          min: 1,
          max: 1,
          value: ['tip', 'state', 'plan-claim', 'touched', 'resume'],
        },
        update: { min: 1, max: 1, value: ['tip', 'state', 'plan-claim', 'touched', 'resume'] },
        'set-state': { min: 2, max: 2, value: ['expect-holder'] },
        remove: { min: 1 },
        get: { min: 1, max: 1 },
        list: { max: 0 },
        'landing-held': { max: 0, boolean: ['strict'], value: ['except'] },
        'landing-age': { min: 1, max: 1 },
      },
    },
  });
  const strict = flags.strict === true;
  const mainDir = resolveMain();
  const { paths } = loadCoordConfig(mainDir);

  const slug = positionals[0];
  // plan 1364 Ship 3: `remove` alone accepts N slugs (a batch close-out's one-commit
  // multi-row removal). Every other mutating command stays single-slug (`positionals[0]`
  // is still `slug`, unchanged) — this array is only consulted by the `remove` branches below.
  const removeSlugs = cmd === 'remove' ? positionals.filter(Boolean) : null;

  // plan 5741 task 4: the LANDING reads come off the claims, not the board.
  if (cmd === 'landing-age') {
    // Minutes since the slug's claim went LANDING (its `stateAt`). Not LANDING (or not held) →
    // exit 1. LANDING with no time → "unknown" exit 0; consumers treat an unknown age as STALE.
    // A batch slug answers for its most recent member (the land marks every member at once).
    const ats = planIdsForSlug(mainDir, slug)
      .map((id) => readLease(mainDir, id))
      .filter((l) => claimState(l) === 'LANDING')
      .map((l) => claimStateAt(l));
    if (!ats.length) return 1;
    const times = ats.map((at) => Date.parse(at ?? '')).filter(Number.isFinite);
    if (!times.length) {
      console.log('unknown');
      return 0;
    }
    console.log(String(Math.max(0, Math.floor((Date.now() - Math.max(...times)) / 60000))));
    return 0;
  }
  if (cmd === 'landing-held') {
    // One line per LANDING plan (formatLandingHeldLine). `--except <slug>` skips
    // the plans that slug names (a land asking whether anyone ELSE is mid-land).
    const except = new Set(flags.except ? planIdsForSlug(mainDir, flags.except) : []);
    const held = landingClaims(mainDir).filter((c) => !except.has(c.planId));
    const slugs = held.length ? inProgressSlugs(mainDir) : new Map();
    for (const c of held) console.log(formatLandingHeldLine(c, slugs.get(c.planId)));
    // plan 4532 review: under --strict a real 'not held' also prints a sentinel, so a caller can
    // tell it apart from Node's own exit 1 on a load-time crash (which prints nothing to stdout).
    if (strict && held.length === 0) console.log('LANDING_HELD=no');
    return held.length > 0 ? 0 : 1; // exit 0 if a plan is LANDING
  }

  // Read-only commands first (no commit).
  if (READONLY.has(cmd)) {
    const content = currentPlanIo(mainDir).read(paths.boardFile);
    if (content === null)
      throw new Error(`board: ${paths.boardFile} not found in current plan snapshot`);
    const { body } = splitBoard(content);
    if (cmd === 'get') {
      const lines = body.split('\n');
      const idx = findRowLineIndex(lines, slug);
      if (idx === -1) {
        console.error(`board: no row for "${slug}"`);
        return 1;
      }
      console.log(lines[idx].trim());
      return 0;
    }
    console.log(body.trim()); // list
    return 0;
  }

  const resolveState = (s) => (s ? STATE_ALIASES[s] || s : undefined);

  // plan 5741 task 4: a session state goes onto the claim. `set-state` with one writes no row;
  // `update` / `claim` still write their other cells, without the state.
  const requested = cmd === 'set-state' ? resolveState(positionals[1]) : resolveState(flags.state);
  const claimTarget = ['claim', 'set-state', 'update'].includes(cmd)
    ? CLAIM_STATE_OF[requested]
    : undefined;
  // A claim's untouched state is ACTIVE, so `claim --state ACTIVE` (the drain's default) has
  // nothing to write. LANDING is written BEFORE the row so a row write failing cannot hide it.
  if (claimTarget && !(cmd === 'claim' && claimTarget === 'ACTIVE')) {
    const results = applyClaimState(mainDir, slug, claimTarget, {
      expectSha: flags['expect-holder'] ?? null,
    });
    const done = results.filter((r) => r.appended).map((r) => r.planId);
    const gone = results.filter((r) => !r.appended).map((r) => r.planId);
    console.log(
      `board: ${slug} → ${claimTarget} on claim${done.length === 1 ? '' : 's'} ` +
        `${done.join(', ') || '(none)'}${gone.length ? ` (already released: ${gone.join(', ')})` : ''}`,
    );
    if (cmd === 'set-state') return 0;
  }

  // Defaults computed ONCE (not per-mutate) so a fresh-base coordWrite retry
  // re-applies the SAME row content rather than re-stamping a drifting date/time.
  const touchedDefault = flags.touched || new Date().toISOString().slice(0, 10);

  // Pure transform: given the freshest board text, return the mutated text. Runs
  // inside coordWrite's mutate AFTER the fresh-base merge, so it always rebuilds
  // its one row against the current board (idempotent on retry).
  const buildContent = (content) => {
    if (cmd === 'set-state') {
      const target = resolveState(positionals[1]);
      // Only the row markers (DONE-ON-BRANCH, SUPERSEDED, or a free-text state) reach here; the
      // session states went onto the claim above.
      // F-018 (plan 1313 coord audit): a `set-state` DEMOTE/teardown transition tolerates an
      // already-absent row — a sibling's concurrent close-out removing it first is a benign race
      // (drain-run/done-worktree already swallow this exact "row not found" throw at 4 call sites;
      // a bare manual CLI invocation, a documented op step, used to hard-fail exit 2 instead). A
      // tolerant no-op leaves `content` unchanged, which coordWrite's own "nothing staged"
      // short-circuit reports as a clean `{noop:true}` — never a phantom commit.
      //
      // A transition INTO LANDING never reaches this row transform (plan 5741 S20): it is a claim
      // event, and it stays STRICT there — no held claim, or a changed holder, fails, so the land's
      // throw still aborts it (review 2026-07-04, plan 810). The claim's `stateAt` is the time the
      // next waiter's staleness math reads (landing-age).
      return setRowState(content, slug, target, { tolerateAbsent: true });
    }
    if (cmd === 'remove') {
      // plan 1364 Ship 3: N slugs → removeRows (tolerant multi-remove, ONE commit).
      // Exactly 1 slug now ALSO tolerates absence (F-018 — mirrors dequeueEntry's idempotent
      // no-op contract; the multi-slug path below already never throws).
      if (removeSlugs.length > 1) return removeRows(content, removeSlugs).content;
      return removeRow(content, slug, { tolerateAbsent: true });
    }
    if (cmd === 'update') {
      return updateRow(content, slug, {
        tip: flags.tip,
        planClaim: flags['plan-claim'],
        touched: flags.touched,
        resume: flags.resume,
        state: claimTarget ? undefined : resolveState(flags.state),
      });
    }
    // claim. The State cell is a placeholder for a session state (the projection renders the
    // claim's); a row marker passed as --state is written as-is.
    return upsertRow(content, {
      slug,
      tip: flags.tip || '`PENDING`',
      state: claimTarget ? ACTIVE_STATE : resolveState(flags.state) || ACTIVE_STATE,
      planClaim: flags['plan-claim'] || '',
      touched: touchedDefault,
      resume: flags.resume || '—',
    });
  };

  const msg = {
    claim: `chore(handoff): claim ${slug} on board`,
    'set-state': `chore(handoff): set ${slug} → ${resolveState(positionals[1])}`,
    update: `chore(handoff): update ${slug} board row`,
    remove:
      removeSlugs && removeSlugs.length > 1
        ? `chore(handoff): remove batch rows (${removeSlugs.join(', ')}) from board`
        : `chore(handoff): remove ${slug} from board`,
  }[cmd];

  // ONE sanctioned write path: coordWrite (plan 5400). `mutate(reader)` reads the board from the
  // exact origin/master tip it will land on, rebuilds its one row, and returns the new bytes; a moved
  // master is a lease rejection and the primitive re-runs `mutate` on the new tip, so the row is
  // always recomputed against the current board (idempotent on retry). No checkout, index or lock.
  // Every non-contention push failure (auth, network, hook) is rethrown as-is, out to main()'s
  // top-level catch, which logs the message and exits 2 - a caller that shells out to this CLI
  // therefore sees a thrown error, and the log line below is reached ONLY on a confirmed-pushed
  // (or genuinely no-op) result.
  const result = mutateBoardMetadata(mainDir, (content) => buildContent(content), {
    message: msg,
    tool: 'board',
  });
  const cmdLabel = removeSlugs && removeSlugs.length > 1 ? removeSlugs.join(', ') : slug;
  // F-018: a tolerant remove/set-state on an already-absent row produces IDENTICAL content, so
  // coordWrite's own no-op short-circuit fires (`{noop:true}`) — report that accurately instead
  // of the misleading "committed + pushed" (nothing was committed).
  if (result?.noop) {
    console.log(`board: ${cmd} ${cmdLabel} — already absent, no-op (idempotent)`);
  } else {
    console.log(`board: ${cmd} ${cmdLabel} — committed + pushed`);
  }
  return 0;
}

// Only run main() when invoked as a CLI (not when imported by tests).
// The exported entry point carries the CLI's exit-code / error-output contract (it used to live in the
// inline `if (process.argv[1] …)` guard), so the root path-compat shim reproduces it exactly.
export async function main() {
  try {
    return await mainCore();
  } catch (e) {
    console.error('board:', e.message);
    return 2;
  }
}

// Only run main() when invoked as a CLI (not when imported by tests).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(await main());
}
