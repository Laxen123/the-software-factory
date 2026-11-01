// CLOUD_ENV_RUNGS (plan 2323): the AUTHORITATIVE ordered table for the `cloudEnv`
// superset ladder — one row per rung, replacing 4 hand-maintained literal sites
// (stamper + 3 more in queue-drain.mjs) that a rung addition (1925/2003 → 2250 →
// 2313) had to touch by hand, silently, if a spot was missed (e.g. missing the
// queue-drain exclude-set membership makes the oracle report `all_blocked`
// instead of `all_fable_or_stub` — see plan 2323's Problem section).
//
// Each row:
//   - `value`: the frontmatter string (the stamper’s `VALID_CLOUD_ENV` is this column,
//     order-preserved).
//   - `rank`: the ADMISSION rank a lane must advertise to run this rung — NOT a
//     distinct integer per rung. `full` and `webkit` share rank 1: a Full-egress
//     lane's WebKit live-render capability (the 2206/2269 production proof)
//     admits both identically, so a rank-based lane check (queue-drain's
//     `laneRank = browserEnv ? Infinity : fullEnv ? 1 : 0`) treats them the
//     same. `browser` alone sits at rank 2 — verified live-Chromium egress no
//     lane advertises today. `trusted` is rank 0, the floor: always admitted.
//   - `exclude`/`excludeReason`: the queue-drain exclude code + human message
//     used when a plan's rung outranks the lane. `null` for `trusted` (never
//     excluded on this axis).
//   - `pinned`: true only for `browser` (see stamp-cloud-exec.mjs’s assertNoBrowserDowngrade) —
//     its acceptance consumes pixel/vision output an engine swap silently
//     invalidates, so the downgrade guard refuses restamping AWAY from a
//     pinned rung to anything lower-ranked. Non-pinned rungs (webkit→
//     full/trusted) are deliberately unguarded — lossy on semantics but
//     strands nothing (plan-2313 judgment call).
export const CLOUD_ENV_RUNGS = [
  { value: 'trusted', rank: 0, exclude: null, excludeReason: null, pinned: false },
  {
    value: 'full',
    rank: 1,
    exclude: 'full-env',
    excludeReason:
      'cloudEnv: full — needs a Full-egress environment (live-host fetches / WebKit install); route to a full-lane drain (--env full)',
    pinned: false,
  },
  {
    value: 'webkit',
    rank: 1,
    exclude: 'webkit-env',
    excludeReason:
      'cloudEnv: webkit — needs live WebKit browser-render egress (DOM/HTML acceptance); ' +
      'a Full-egress lane provides it (plans 2206/2269) — route to a full-lane drain (--env full)',
    pinned: false,
  },
  {
    value: 'browser',
    rank: 2,
    exclude: 'browser-env',
    excludeReason:
      'cloudEnv: browser — needs a lane with verified live headless-Chromium egress ' +
      '(a plain Full-egress environment has fetch/WebKit egress but not verified ' +
      'Chromium-TLS egress, see the 2241 evidence in ' +
      'docs/coord/cloud-drains.md § The autonomy axis); since plan 3823 the browser body is ' +
      'the FLEET DEFAULT rather than a single-account exception — the account registry marks ' +
      'every Claude drain slot (each account claude-full) ' +
      '`browser`, and the reconciler renders claude-browser.md for them. WHICH slots have that ' +
      'body pushed onto the live trigger, and which are enabled, are both LIVE state ' +
      'this literal must never assert: read the dated fleet log for the current binding, ' +
      'and ask ' +
      'the trigger-body sync tool (in dry-run mode) which bodies are actually in ' +
      'sync. ' +
      'You are seeing this code because the run that produced it asked for a LOWER ' +
      'rung: re-run with --env browser, or route to a local/interactive session.',
    pinned: true,
  },
];

// CLOUD_ENV_TIERS (plan 5364): the ONE drain-side table of env tiers — `(value, rank,
// isFullEgress)` — that queue-drain's `CLOUD_ENV_LANES` (the CLI `--env` values), the routine
// generator's `ENVS` + `isFullEgress` (cloud-routine-specs.mjs) and the cloud-session-drain
// env-box mapping all derive from, so a tier is one row here, not three literals.
//   - `value`: the drain's env name; `trusted` is the flagless floor (not a CLI `--env` value).
//   - `rank`: the lane's ADMISSION rank against CLOUD_ENV_RUNGS rows. `browser` is `Infinity`,
//     not today's max rung rank: it is the top of the superset ladder and must admit any rung a
//     later plan adds above it (queue-drain.test.mjs pins this).
//   - `isFullEgress`: the FULL-EGRESS FAMILY flag (plan 3754) — `browser` is a superset of
//     `full`, so anywhere a generated body branches on "has Full-egress network access" it keys
//     off this flag, never an env-name compare. Per-env prose stays content in its owner.
// Plan 5364 retired plan 2387's mirror-only constraint on this table (sibling coord sharing is
// gone, and queue-drain already imports this module).
export const CLOUD_ENV_TIERS = [
  { value: 'trusted', rank: 0, isFullEgress: false },
  { value: 'full', rank: 1, isFullEgress: true },
  { value: 'browser', rank: Infinity, isFullEgress: true },
];

/** The tier row for an env value, or `undefined` when unrecognised. */
export function cloudEnvTier(value) {
  return CLOUD_ENV_TIERS.find((t) => t.value === value);
}

/** True for the full-egress family (`full`, `browser`); false for `trusted` and unknown values. */
export function isFullEgressEnv(value) {
  return cloudEnvTier(value)?.isFullEgress === true;
}
