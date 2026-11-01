import { currentPlanIo } from './plan-store-ref.mjs';
import { mutateBoardMetadata, readIntentClaims } from './board-view.mjs';
// scripts/board.mjs
// Atomic owner of handoff-board.md mutations. One invocation = one
// read→mutate-one-row→stage-one-file→commit→push→retry cycle, run from the
// resolved main worktree ($MAIN) on master. Eliminates the held-edit window
// that caused the shared-index race class (see plan 205 / spec 2026-05-28).
//
// Usage:
//   node scripts/board.mjs claim <slug> --state ACTIVE --plan-claim "<cell text>" --touched "<date>" [--tip <sha>] [--resume "<text>"]
//   node scripts/board.mjs set-state <slug> <STATE|alias>
//   node scripts/board.mjs update <slug> [--tip <sha>] [--plan-claim "<text>"] [--touched "<date>"] [--resume "<text>"] [--state <STATE>]
//   node scripts/board.mjs remove <slug> [<slug>...]   # multi-slug: ONE commit, tolerant of any subset already absent (plan 1364 Ship 3)
//   node scripts/board.mjs get <slug>            # read-only, prints the row
//   node scripts/board.mjs list                  # read-only, prints all rows
//   node scripts/board.mjs landing-held [--except <slug>] [--strict]   # exit 0 if a 🟢 LANDING row exists
//   node scripts/board.mjs landing-age <slug>    # read-only: minutes since the LANDING claim (exit 0); non-LANDING → exit 1
//   node scripts/board.mjs set-state <slug> LANDING [--landing-at <iso>]   # stamps the claim time (default: now)
//
// The CALLER composes rich cell prose (plan-claim / resume); board.mjs only places it.

import { pathToFileURL } from 'node:url';
import { resolveMain } from './coord-git.mjs';
import { parseFlags } from './parse-flags.mjs';
import { loadCoordConfig } from './coord-config.mjs';
import {
  setRowState,
  updateRow,
  upsertRow,
  removeRow,
  removeRows,
  splitBoard,
  findRowLineIndex,
  landingRows,
  stampLanding,
  landingInfo,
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
          value: ['tip', 'state', 'plan-claim', 'touched', 'resume', 'landing-at'],
        },
        update: { min: 1, max: 1, value: ['tip', 'state', 'plan-claim', 'touched', 'resume'] },
        'set-state': { min: 2, max: 2, value: ['landing-at'] },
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

  // Read-only commands first (no commit).
  if (READONLY.has(cmd)) {
    const content = currentPlanIo(mainDir).read(paths.boardFile);
    if (content === null)
      throw new Error(`board: ${paths.boardFile} not found in current plan snapshot`);
    const { body } = splitBoard(content);
    if (cmd === 'landing-age') {
      // Minutes since this row claimed LANDING (stamped via set-state … --landing-at).
      // Non-LANDING (or absent) row → exit 1. LANDING row with no stamp → "unknown"
      // exit 0; consumers treat an unknown age as STALE (can't prove healthy).
      const info = landingInfo(content, slug, Date.now());
      if (!info.landing) return 1;
      console.log(info.ageMin == null ? 'unknown' : String(info.ageMin));
      return 0;
    }
    if (cmd === 'landing-held') {
      // Column-aware (board-lib.landingRows): a substring scan would false-match
      // "🟢 LANDING" inside another row's resume prose and deadlock the mutex.
      const held = landingRows(body, flags.except);
      held.forEach((l) => console.log(l.trim()));
      // plan 4532 review: under --strict a real 'not held' also prints a sentinel, so a caller can
      // tell it apart from Node's own exit 1 on a load-time crash (which prints nothing to stdout).
      if (strict && held.length === 0) console.log('LANDING_HELD=no');
      return held.length > 0 ? 0 : 1; // exit 0 if a LANDING row is held
    }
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

  // Defaults computed ONCE (not per-mutate) so a fresh-base coordWrite retry
  // re-applies the SAME row content rather than re-stamping a drifting date/time.
  const intentClaims = ['claim', 'set-state', 'update'].includes(cmd)
    ? readIntentClaims(mainDir)
    : undefined;
  const touchedDefault = flags.touched || new Date().toISOString().slice(0, 10);
  const landingAtDefault = flags['landing-at'] || new Date().toISOString();

  // Pure transform: given the freshest board text, return the mutated text. Runs
  // inside coordWrite's mutate AFTER the fresh-base merge, so it always rebuilds
  // its one row against the current board (idempotent on retry).
  const buildContent = (content) => {
    if (cmd === 'set-state') {
      const target = resolveState(positionals[1]);
      // F-018 (plan 1313 coord audit): a `set-state` DEMOTE/teardown transition tolerates an
      // already-absent row — a sibling's concurrent close-out removing it first is a benign race
      // (drain-run/done-worktree already swallow this exact "row not found" throw at 4 call sites;
      // a bare manual CLI invocation, a documented op step, used to hard-fail exit 2 instead). A
      // tolerant no-op leaves `content` unchanged, which coordWrite's own "nothing staged"
      // short-circuit reports as a clean `{noop:true}` — never a phantom commit.
      //
      // A transition INTO LANDING is the OPPOSITE semantic: it CLAIMS the scoped cross-session
      // land signal. done-worktree stamps it through board.mjs right before merging and, in the
      // default (non-`--wait`) mode, that step's throw is DESIGNED to propagate and abort the land
      // (plan 810 sets landingRowSet BEFORE this step so the finally still demotes the LANDING row on
      // such a throw). Silently tolerating an absent row here would drop the 🟢 LANDING marker a
      // sibling's overlapping-shard preflight (landingRows) checks, letting a conflicting 🟥 land
      // start unseen (review 2026-07-04). So the LANDING stamp stays STRICT — throws if the row is
      // gone. The stamp also records the claim time (default now) for the next waiter's staleness
      // math (landing-age); --landing-at overrides.
      if (target === LANDING_STATE) return stampLanding(content, slug, landingAtDefault);
      return setRowState(content, slug, target, { tolerateAbsent: true, intentClaims });
    }
    if (cmd === 'remove') {
      // plan 1364 Ship 3: N slugs → removeRows (tolerant multi-remove, ONE commit).
      // Exactly 1 slug now ALSO tolerates absence (F-018 — mirrors dequeueEntry's idempotent
      // no-op contract; the multi-slug path below already never throws).
      if (removeSlugs.length > 1) return removeRows(content, removeSlugs).content;
      return removeRow(content, slug, { tolerateAbsent: true });
    }
    if (cmd === 'update') {
      return updateRow(
        content,
        slug,
        {
          tip: flags.tip,
          planClaim: flags['plan-claim'],
          touched: flags.touched,
          resume: flags.resume,
          state: resolveState(flags.state),
        },
        { intentClaims },
      );
    }
    // claim
    const state = resolveState(flags.state) || '🔄 ACTIVE';
    const built = upsertRow(
      content,
      {
        slug,
        tip: flags.tip || '`PENDING`',
        state,
        planClaim: flags['plan-claim'] || '',
        touched: touchedDefault,
        resume: flags.resume || '—',
      },
      { intentClaims },
    );
    // Claiming straight into LANDING (rare) still stamps the claim time.
    if (state === LANDING_STATE) return stampLanding(built, slug, landingAtDefault);
    return built;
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
