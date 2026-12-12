#!/usr/bin/env node
// scripts/coord/mine-spec-pass-effort-arms.mjs — plan 3047 readout tooling.
//
// The spec-pass effort EXPERIMENT (plan 3047, seeded by archived plan 3004) asks: does the effort
// tier a plan's spec-pass ran at change what happens to that plan downstream? Plan 3004 work item A
// shipped the arm label — every `--provenance` spec-pass stamps `specReviewBy: <model>/<effort>` —
// and the operator's ad-hoc-random choice among high/xhigh/max (ruling 2026-08-09) is the
// assignment mechanism. This script is the READOUT: it joins those arm labels, per plan id, to the
// three outcome families the plan's § Design names, using nothing but committed repo state.
//
// It is TOOLING, not a one-off, because the experiment RE-TRIPS: the plan's trip condition is
// "revisit when >=30 declared plans per tier in >=2 tiers", plus "operator asks for an interim
// readout at any time". Plan 3004 work item B's join was a scratch script and its semantics now
// live only in prose (output/reports/3004-spec-pass-effort-join-2026-08-09/readout.md); this file
// exists so the NEXT trip re-runs the same join instead of re-deriving it.
//
// Usage:
//   node scripts/coord/mine-spec-pass-effort-arms.mjs [--json] [--since YYYY-MM-DD]
//
// Outputs a markdown readout on stdout (or the raw report object with --json).
//
// FOUR outcome families, all from committed state — see the plan's § Design (cost is plan 3609,
// pre-registered as trip 3's PRIMARY by ruling R8 — the benefit-side three below had already run
// three flat readouts with nothing on the cost side of the ledger to weigh against):
//   1. Review verdict + findings counts at land — the plan-2346 seams, read through that miner's
//      OWN published `--json` CLI contract (spawned once) rather than a second copy of its
//      session-doc parse.
//   2. Plan-lifecycle BOUNCE events — status-folder transitions mined from git history. A plan
//      routed to waiting-grill/ or waiting-operator/ AFTER its spec stamp is the plan's named
//      "the spec-pass did not settle it" signal.
//   3. Land success + time-to-land, measured from the spec stamp.
//   4. Spec-pass COST — the `specCost` frontmatter stamp (plan 3609 E2), read the same way outcome
//      2 is (a `-G`-pickaxed diff-log pass over the plans tree) and turned into a per-plan token
//      DELTA by `buildCostDeltas` (E3): `specCost` is recorded cumulative-per-session, so a
//      single plan's cost is the difference against the previous specCost record for the SAME
//      session, in stamp-commit order across every plan that session touched.
//
// WHY GIT HISTORY AND NOT THE PLAN BODY: a plan's body records where it rests NOW. The bounce
// events are precisely the states it passed THROUGH and left, which only the commit history holds.
// Three whole-tree `git log` passes (folder transitions, the specReviewBy-pickaxed stamp diff, and
// the specCost-pickaxed cost diff) cost roughly ~10s together; the per-plan `--follow` alternative
// measured 13.7s PER PLAN.
//
// SHALLOW-CLONE HAZARD (measured in this script's own first run, a cloud sandbox): a shallow clone
// silently yields an EMPTY history, which would render as "no plan ever bounced" — a false clean
// result, not an error. `main()` therefore refuses — loudly, with the deepen command — when not one
// stamped plan has a spec-stamp commit inside the available history.

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { collectPlanStamps, DEFAULT_PLANS_ROOT } from './read-plan-stamps.mjs';
import {
  classifyPlanRel,
  claimedIdOfBasename,
  readFrontmatterScalar,
  WAITING_GRILL_FOLDER,
  WAITING_OPERATOR_FOLDER,
  PENDING_APPROVAL_FOLDER,
  ARCHIVE_FOLDER,
} from './build-index-lib.mjs';
import { parsePlanBasename } from './batches-view.mjs';
import { parseFlags } from './parse-flags.mjs';
import { repoRootFrom } from './scripts-anchor.mjs';

// `fileURLToPath`, not `new URL(...).pathname` — the Windows `/C:/...` trap documented at length
// in mine-sonnet-lane-executor-telemetry.mjs's own copy of this constant.
const REPO_ROOT = repoRootFrom(path.dirname(fileURLToPath(import.meta.url)));
const PLANS_PATHSPEC = 'docs/superpowers/plans';

// The tiers the operator's ruled arm set uses. Plan 3047 ruling 2 (2026-08-09) set it to
// high/xhigh/max and put `medium` out of the experiment's reach; plan 3302 ruling R5 (2026-09-01)
// AMENDED that half and ADMITTED `medium` as a live arm, so it is a first-class cell here rather
// than a described-only curiosity. Why the amendment: trip 2's pre-registered primary went null at
// 96.6% power, so medium-vs-high (H6) is the only live question left — and it is the bigger
// practical prize, since a plateau at `medium` drops the spec-pass default a tier for every plan.
// R2's ad-hoc (non-randomised) assignment cadence is UNCHANGED — only the arm set widened.
// Ordered by ascending effort. That order governs the surfaces rendered FROM this array in array
// order — `emptyRuledTiers` and the Method section's Assignment bullet — so a reader sees the tiers
// as a ladder. It is NOT the cells table's order: `aggregate` sorts cells by observation count
// descending, and those keys are `model/effort` pairs, which no single effort ranking orders.
// An unruled stamp that DOES appear is still reported in its own row rather than dropped, because a
// silently-discarded arm label is indistinguishable from an arm that never ran.
export const RULED_EFFORT_TIERS = ['medium', 'high', 'xhigh', 'max'];

// The waiting states that count as a POST-SPEC BOUNCE — the plan's § Design outcome 2. A plan
// routed here after being specced is one the spec-pass did not settle: grill/operator are the
// judgment-question lanes, and a re-spec downgrade lands the plan back in pending-approval.
// `waiting-blocked`, `waiting-date` and `waiting-trip` are deliberately EXCLUDED: they encode an
// external dependency (another plan, a date, a threshold), which no amount of spec-pass effort
// could have avoided, so counting them would score spec quality on something it does not control.
export const BOUNCE_FOLDERS = [
  WAITING_GRILL_FOLDER,
  WAITING_OPERATOR_FOLDER,
  PENDING_APPROVAL_FOLDER,
];

// --- arm labels -------------------------------------------------------------

// `specReviewBy` is written by hand-ish tooling across a fleet of sessions and has drifted in its
// MODEL half only: `fable`, `fable-5` and `claude-fable-5` are one model written three ways (48/41/
// 33 archive rows at the 2026-08-19 trip). Collapsing them is not cosmetic — leaving them split
// would shard the fable-high arm into three under-powered cells and hide the very contrast this
// experiment exists to make. The EFFORT half is a closed vocabulary and is never rewritten here: an
// unrecognized effort is surfaced as-is so a new tier shows up as itself rather than as noise.
export function parseArmLabel(specReviewBy) {
  if (!specReviewBy) return null;
  const raw = String(specReviewBy).trim();
  if (!raw) return null;
  if (raw.toLowerCase() === 'undeclared') {
    // The cloud-sweep stratum (plan 3047 § Design): a real, meaningful label — "this spec-pass ran
    // somewhere that does not report its effort" — not a missing value. It forms its own row.
    return { model: null, effort: null, declared: false, raw };
  }
  const slash = raw.lastIndexOf('/');
  if (slash <= 0 || slash === raw.length - 1)
    return { model: null, effort: null, declared: false, raw };
  const model = normalizeModelHalf(raw.slice(0, slash));
  const effort = raw
    .slice(slash + 1)
    .trim()
    .toLowerCase();
  return { model, effort, declared: true, raw };
}

function normalizeModelHalf(model) {
  const m = String(model)
    .trim()
    .toLowerCase()
    .replace(/^claude-/, '');
  // `fable` (the bare family name, 33 rows) means the same session model as `fable-5`. Same for a
  // bare `opus`. Anything already carrying a version stays untouched.
  if (m === 'fable') return 'fable-5';
  if (m === 'opus') return 'opus-5';
  return m;
}

// --- git history ------------------------------------------------------------

function runGit(args, { cwd = REPO_ROOT, exec = execFileSync } = {}) {
  return String(
    exec('git', args, {
      cwd,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    }),
  );
}

// Parse `git log --format='C\t<ts>\t<sha>' --name-status` output into commits with their file
// changes. Exported for the tests, which is also the only reason it takes text rather than running
// git itself: a fixture is a string, and the alternative (a fixture git repo per case) is the
// heavyweight scaffold the scripts battery already pays for elsewhere.
export function parseNameStatusLog(text) {
  const commits = [];
  let current = null;
  for (const line of String(text).split('\n')) {
    if (!line.trim()) continue;
    if (line.startsWith('C\t')) {
      const [, ts, sha] = line.split('\t');
      current = { ts: Number(ts), sha, changes: [] };
      commits.push(current);
      continue;
    }
    if (!current) continue;
    const parts = line.split('\t');
    const status = parts[0];
    if (status.startsWith('R') && parts.length >= 3) {
      current.changes.push({ status: 'R', oldPath: parts[1], path: parts[2] });
    } else if (parts.length >= 2) {
      current.changes.push({ status: status[0], oldPath: null, path: parts[1] });
    }
  }
  return commits;
}

// `docs/superpowers/plans/<status>/[<category>/]<id>-<slug>.md` → {id, folder}. Returns null for
// anything that is not a plan file (README, a batch.md, a stray note), so those never become
// phantom lifecycle events.
export function planRefFromPath(p) {
  if (!p || !p.endsWith('.md')) return null;
  if (!p.startsWith(PLANS_PATHSPEC + '/')) return null;
  // gpt-review findings [15]/[16]: this used to hand-roll `segs[0]` for the status folder and
  // `/^(\d+)-/` for the id — a second encoding of two rules build-index-lib.mjs already owns.
  // `classifyPlanRel` is the ONE plans-relative path classifier (it also gets the category
  // subfolder right, which the hand-rolled split did only by accident), and
  // `claimedIdOfBasename` is the ONE "which id does this basename genuinely claim" test —
  // notably it REJECTS a legacy date-prefixed archive name (`2026-05-17-x.md`), which the naked
  // `\d+` regex happily read as plan id "2026".
  const { statusFolder, basename } = classifyPlanRel(p.slice(PLANS_PATHSPEC.length + 1));
  if (!statusFolder) return null;
  const id = claimedIdOfBasename(basename);
  return id ? { id, folder: statusFolder } : null;
}

// Per plan id, the ordered list of {ts, folder} it occupied. Built from A/R records (a D is the
// other half of a rename git already paired, or a genuine delete — either way it adds no NEW
// residence, so it is not an entry).
export function buildFolderTimelines(commits) {
  const byId = new Map();
  // git log is newest-first; walk it oldest-first so each timeline reads forward in time.
  for (const c of [...commits].reverse()) {
    for (const ch of c.changes) {
      if (ch.status !== 'A' && ch.status !== 'R') continue;
      const ref = planRefFromPath(ch.path);
      if (!ref) continue;
      if (!byId.has(ref.id)) byId.set(ref.id, []);
      const tl = byId.get(ref.id);
      // Collapse a repeat of the same folder (a rename WITHIN a status folder — e.g. the
      // `stamp execModel: fable` pass renaming `NNN-Pipe-…` to `NNN-FABLE-Pipe-…` — is not a
      // lifecycle transition, and counting it would inflate every arm's churn identically).
      if (tl.length && tl[tl.length - 1].folder === ref.folder) continue;
      tl.push({ ts: c.ts, folder: ref.folder, sha: c.sha });
    }
  }
  return byId;
}

// Per plan id, the timestamp of the EARLIEST commit that added or rewrote ITS OWN `specReviewBy:`
// line, parsed from a `-G '^specReviewBy:' -p --unified=0` log.
//
// TWO deliberate choices, both load-bearing:
//   `-G` (regex over the diff text), not `-S` (occurrence COUNT) — a re-spec that rewrites the tier
//   in place leaves the count unchanged, so `-S` would miss exactly the re-spec events the plan's
//   § Design outcome 2 asks about.
//   Per-FILE attribution, not per-commit — the repo's spec-sweep commits stamp MANY plans at once
//   (`docs(plans): spec-sweep NNN-08-06Z17 — NNN spec-pass rulings`), and a commit that stamps
//   plan A while merely renaming plan B would otherwise hand B plan A's spec time. Since the
//   rollup takes the EARLIEST such timestamp, that error moves a plan's spec moment BACKWARD,
//   inflating its measured bounce count with transitions that happened before it was ever specced.
//   So we read the per-file diff and only credit a file whose own hunk carries the added line.
// THIRD choice, added by gpt-review findings [10]/[11]/[18]: this returns EVERY stamp event per
// plan, not one timestamp. A plan first stamped `undeclared` by a cloud sweep and later re-specced
// to a real arm has two events; timing the declared arm from the undeclared one hands it a spec
// moment it never had, and — because bounces are counted from that moment — credits it with
// transitions that happened under the earlier pass. `specTsForArm` below does the choosing.
export function buildSpecStampTimes(fileLevelEvents) {
  const byId = new Map();
  for (const ev of fileLevelEvents) {
    const ref = planRefFromPath(ev.path);
    if (!ref) continue;
    if (!byId.has(ref.id)) byId.set(ref.id, []);
    byId.get(ref.id).push({ ts: ev.ts, value: ev.value });
  }
  for (const list of byId.values()) list.sort((a, b) => a.ts - b.ts);
  return byId;
}

// The spec moment for the arm a plan CURRENTLY carries: the EARLIEST stamp event whose own value
// normalizes to the same arm label, or `null` when no event matches. Comparison goes through
// `parseArmLabel` on both sides so the model-half spelling drift (`fable` / `fable-5` /
// `claude-fable-5`) cannot cause a spurious miss.
//
// NO FALLBACK (gpt-review round 2, findings [1]–[4] and [14]). The first version fell back to the
// earliest stamp of ANY arm, reasoning that a slightly-early spec moment beat dropping the plan.
// That was wrong in the way that matters here: a wrong-arm timestamp is indistinguishable from a
// right one downstream, so it would quietly feed a fabricated spec moment into the bounce and
// time-to-land columns while `bouncesKnown` still read `true`. Returning null routes the plan into
// the honest "spec time unknown" bucket the report already counts and prints. Measured cost of the
// stricter rule at the 2026-08-19 trip: ZERO — all 214 stamped plans match an event of their own
// arm, so the fallback never fired in production.
//
// EARLIEST, not latest ([11]): the question this timestamp answers is "when did THIS arm's
// spec-pass happen", and a plan stamped twice at the same tier was first specced at that tier at
// the earlier moment — bounces after it belong to that pass. 3 plans carried more than one matching
// stamp at this trip, so the choice is live, not theoretical.
export function specTsForArm(events, currentSpecReviewBy) {
  if (!events || !events.length) return null;
  const want = armIdentity(parseArmLabel(currentSpecReviewBy));
  if (!want) return null;
  // Round-3 finding [7]: `.find()` returned the first match in ARRAY order, so "earliest" was only
  // true because `buildSpecStampTimes` happens to sort. This function is exported and its contract
  // says earliest — take the minimum explicitly rather than depending on a caller's ordering.
  let best = null;
  for (const e of events) {
    if (armIdentity(parseArmLabel(e.value)) !== want) continue;
    if (best === null || e.ts < best) best = e.ts;
  }
  return best;
}

function armIdentity(arm) {
  if (!arm) return null;
  return arm.declared ? `${arm.model}/${arm.effort}` : arm.raw.toLowerCase();
}

// Parse `git log --format='C\t<ts>\t<sha>' -p --unified=0` into one event per (commit, file) whose
// own diff hunk ADDS a `specReviewBy:` line. Exported for the tests for parseNameStatusLog's
// reason: the input is a string, so a fixture is a string.
// `key` (plan 3609, additive): the frontmatter key whose ADDED line to credit. Defaults to
// `specReviewBy` — every existing caller/test passes one argument and gets the original
// behaviour unchanged. The miner's cost join (E3) reuses this same scanner with `key:
// 'specCost'`, rather than a second hand-copied diff walker: the shape (one event per
// commit+file whose OWN hunk adds the key, VALUE normalized through readFrontmatterScalar) is
// identical for any single-line frontmatter scalar, cost included.
export function parseSpecStampDiffLog(text, key = 'specReviewBy') {
  const events = [];
  const addedLineRx = new RegExp(`^\\+${key}:`);
  let ts = null;
  let sha = null;
  let file = null;
  let credited = false;
  const flush = () => {
    file = null;
    credited = false;
  };
  for (const line of String(text).split('\n')) {
    if (line.startsWith('C\t')) {
      const [, t, s] = line.split('\t');
      ts = Number(t);
      sha = s;
      flush();
      continue;
    }
    if (line.startsWith('diff --git ')) {
      flush();
      // `diff --git a/<old> b/<new>` — take the b/ side, which is where the file LIVES after this
      // commit and therefore the name planRefFromPath should resolve.
      const m = line.match(/ b\/(.+)$/);
      file = m ? m[1] : null;
      continue;
    }
    if (!file || credited || ts === null) continue;
    // `+++`/`---` are headers, not content; a real added line is `+specReviewBy: …`.
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (addedLineRx.test(line)) {
      // The VALUE matters, not just the moment: `specTsForArm` uses it to tell a plan's real arm
      // stamp from an earlier `undeclared` one (round-1 findings [10]/[11]/[18]).
      //
      // Round-2 findings [5]–[8]: this used to hand-roll `split('#')[0].trim()`, a third-hand
      // re-encoding of YAML scalar cleanup that silently disagreed with the reader every OTHER
      // stamp goes through — a quoted stamp (`specReviewBy: "fable-5/high"`) would keep its quotes
      // here, fail to match the same plan's frontmatter-read value, and (post-fallback-removal)
      // drop that plan into "spec time unknown" for a purely cosmetic difference. Feed the line to
      // `readFrontmatterScalar` as a one-key frontmatter block instead, so both sides of the
      // comparison are normalized by the same rules by construction. (For `specCost`, this is
      // also what strips the single-quote YAML wrapper — E2's `specCost: '{"in":…}'` — back to
      // the bare JSON text, or the bare `null` literal.)
      const value = readFrontmatterScalar(`---\n${line.slice(1)}\n---\n`, key) || '';
      events.push({ ts, sha, path: file, value });
      credited = true;
    }
  }
  return events;
}

// --- cost (plan 3609 E3) -----------------------------------------------------

// Parse one `specCost:` frontmatter VALUE (as `parseSpecStampDiffLog(text, 'specCost')` hands it
// back — the raw JSON text with its single-quote YAML wrapper already stripped, or the bare
// literal `null`) into the usage object it encodes, or `null` for anything that isn't a resolved
// cost: absent, the literal `null`, or a malformed/hand-edited line. NEVER throws — a corrupt
// specCost line must degrade this ONE stamp's cost to "unknown", not crash the whole readout.
//
// Review round 1 finding [1]: "parses as JSON" is NOT the same as "is a usage record". A
// hand-edited or corrupted committed line can be perfectly valid JSON carrying a STRING counter
// (`{"in":"redacted",…}`), and accepting it makes sumCostTokens string-CONCATENATE rather than
// add — which coerces the running `cell.costTokensSum` to a string and renders that whole arm's
// average as NaN. So the four counters are type-checked here, at the parse boundary: anything
// that is not a finite number in all four slots degrades to `null` (unknown), which is exactly
// the costKnown:false path the null-not-zero rule already routes correctly.
const COST_COUNTERS = ['in', 'out', 'cacheRead', 'cacheWrite'];
export function parseSpecCostValue(raw) {
  const s = raw == null ? '' : String(raw).trim();
  if (!s || s === 'null') return null;
  let obj;
  try {
    obj = JSON.parse(s);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  if (!COST_COUNTERS.every((k) => Number.isFinite(obj[k]))) return null;
  return obj;
}

// The four token counters, summed — `null` (not 0) when `usage` itself is `null`, so a caller
// that forgets the null check gets a loud NaN instead of a silently-wrong zero.
export function sumCostTokens(usage) {
  if (!usage) return null;
  return (usage.in || 0) + (usage.out || 0) + (usage.cacheRead || 0) + (usage.cacheWrite || 0);
}

// Per plan id, per stamp-commit timestamp, the COST DELTA of that spec-pass (plan 3609 E3).
// `specCost` is recorded CUMULATIVE-per-session at stamp time (E2) — deliberately, so nothing
// needs to persist between stamps — which means a single plan's cost is the DIFFERENCE against
// the previous specCost record carrying the SAME sessionId, walking every specCost stamp in the
// repo IN STAMP-COMMIT ORDER ACROSS ALL PLANS (not per-plan order): one session specs many plans
// in a row, so "the previous record" for plan B's stamp is usually plan A's stamp, not an earlier
// stamp of B itself.
//
// The session's chronologically FIRST stamp has no prior record to diff against — that row
// reports the raw cumulative value (the best available reading, though it still carries whatever
// the session had already spent before this first spec-pass) and is flagged
// `costFirstInSession: true` so a consumer (trip 3's analysis) can exclude or caveat it.
//
// NEVER AVERAGE OVER UNKNOWNS (the same rule `bouncesKnown` pins for bounce rate): a record
// carrying no recoverable `sessionId` — the literal `specCost: null` (E1 resolution failure), or
// a malformed/hand-edited line — reports `costKnown: false, costTokens: null` and, critically,
// NEVER updates any session's running ledger: a `sessionId` only ever exists INSIDE a
// successfully-resolved usage object (E2 never writes one alongside a null cost), so there is no
// partial "known session, unknown value" state to guard against here — a truthy `sessionId`
// always carries a valid `usage` to diff with or record as a baseline.
//
// Plan 6486: a row stamped `"cumulative":false` (a spec-pass helper's own transcript, stamped
// with its `agentId`) is that plan's WHOLE cost: cost known, never first in session, and it
// neither reads nor updates the session's running ledger, so it is never subtracted from or by
// another row. Old-form rows (absent `cumulative`, or `true`) walk exactly as before.
export function buildCostDeltas(costEvents) {
  const withMeta = [];
  for (const ev of costEvents) {
    const ref = planRefFromPath(ev.path);
    if (!ref) continue;
    withMeta.push({ ts: ev.ts, id: ref.id, usage: parseSpecCostValue(ev.value) });
  }
  // Stamp-commit order ACROSS ALL PLANS — the ledger this walks is global, not per-plan.
  withMeta.sort((a, b) => a.ts - b.ts);
  const lastBySession = new Map();
  const byPlanTs = new Map();
  for (const ev of withMeta) {
    const sessionId = ev.usage && ev.usage.sessionId;
    let result;
    if (!sessionId) {
      result = { costKnown: false, costTokens: null, costFirstInSession: false };
    } else if (ev.usage.cumulative === false) {
      result = { costKnown: true, costTokens: sumCostTokens(ev.usage), costFirstInSession: false };
    } else {
      const prev = lastBySession.get(sessionId);
      if (prev === undefined) {
        result = { costKnown: true, costTokens: sumCostTokens(ev.usage), costFirstInSession: true };
      } else {
        result = {
          costKnown: true,
          costTokens: sumCostTokens(ev.usage) - sumCostTokens(prev.usage),
          costFirstInSession: false,
        };
      }
      lastBySession.set(sessionId, { ts: ev.ts, usage: ev.usage });
    }
    if (!byPlanTs.has(ev.id)) byPlanTs.set(ev.id, new Map());
    byPlanTs.get(ev.id).set(ev.ts, result);
  }
  return byPlanTs;
}

export function mineGitEvents({ exec = execFileSync, cwd = REPO_ROOT } = {}) {
  const timelineLog = runGit(
    ['log', '--format=C%x09%ct%x09%H', '--name-status', '-M', '--', PLANS_PATHSPEC],
    { exec, cwd },
  );
  const stampLog = runGit(
    [
      'log',
      '-G',
      '^specReviewBy:',
      '--format=C%x09%ct%x09%H',
      '-p',
      '--unified=0',
      '-M',
      '--',
      PLANS_PATHSPEC,
    ],
    { exec, cwd },
  );
  // A SEPARATE `-G` pass, not a re-scan of stampLog above (plan 3609 E3): `-G` filters COMMITS
  // whose diff changes the pattern's matches, and a re-stamp that keeps the SAME arm (so
  // `specReviewBy`'s line is byte-identical, no diff hunk at all for it) but records a NEW
  // cumulative cost still needs to be found — it would silently vanish from `stampLog`'s commit
  // set. Costs roughly what the other two full-history passes already cost (~3.5s each,
  // measured); correctness here matters more than the extra pass.
  const costLog = runGit(
    [
      'log',
      '-G',
      '^specCost:',
      '--format=C%x09%ct%x09%H',
      '-p',
      '--unified=0',
      '-M',
      '--',
      PLANS_PATHSPEC,
    ],
    { exec, cwd },
  );
  const timelineCommits = parseNameStatusLog(timelineLog);
  const stampEvents = parseSpecStampDiffLog(stampLog);
  const costEvents = parseSpecStampDiffLog(costLog, 'specCost');
  const oldestTs = timelineCommits.length ? Math.min(...timelineCommits.map((c) => c.ts)) : null;
  return {
    timelines: buildFolderTimelines(timelineCommits),
    specStampTs: buildSpecStampTimes(stampEvents),
    costByPlanTs: buildCostDeltas(costEvents),
    historyOldestTs: oldestTs,
    timelineCommitCount: timelineCommits.length,
    stampCommitCount: new Set(stampEvents.map((e) => e.sha)).size,
  };
}

// --- per-plan outcome rollup ------------------------------------------------

// The cost of every spec-pass this plan had AT ITS CURRENT ARM, summed (review round 1 finding
// [0] — see rollupPlan's header for why a single specTs lookup was wrong).
//
// `specEvents` is the plan's own specReviewBy event list (`git.specStampTs.get(id)`), each
// `{ts, value}`. The arm in effect at a cost entry's commit is the value of the latest event at
// or before it. When NO event precedes it the arm is UNKNOWN and the whole plan's arm cost is
// reported unknown — never guessed from the plan's current specReviewBy (round-2 review finding;
// see the NO FALLBACK note on `armAt` below for the misattribution that fallback caused). The
// ordinary single-stamp plan is unaffected: `--spec-review` writes specReviewBy and specCost in
// the SAME commit (E2), so its governing event always sits at exactly the cost entry's own ts.
//
// Returns the same three-field shape the row carries, so rollupPlan destructures it directly.
export function rollupArmCost({
  costByTs = null,
  specEvents = [],
  currentSpecReviewBy = null,
} = {}) {
  const unknown = { costKnown: false, costTokens: null, costFirstInSession: false };
  if (!costByTs || !costByTs.size) return unknown;
  const want = armIdentity(parseArmLabel(currentSpecReviewBy));
  if (!want) return unknown;
  // Newest-first, so the first event at or before a cost ts is the one in force there.
  const events = [...(specEvents || [])].sort((a, b) => b.ts - a.ts);
  // NO FALLBACK (round 2 review finding) — the sibling `specTsForArm` refuses to guess an arm it
  // has no recorded event for, and so must this. Falling back to `currentSpecReviewBy` here would
  // silently credit a pre-history pass's spend to whatever tier the plan carries TODAY: a
  // queue-head rebase/squash can collapse the commit that ADDED the original `specReviewBy` line
  // out of the `-G specReviewBy` scan while the deliberately-independent `-G specCost` scan still
  // carries that pass's cost, so an early `high` pass would inflate a later `xhigh` arm — with
  // `costKnown` still true, so nothing downstream is ever told the attribution was a guess.
  // `null` means "cannot place this entry", which is never equal to `want`.
  const armAt = (ts) => {
    const governing = events.find((e) => e.ts <= ts);
    return governing ? armIdentity(parseArmLabel(governing.value)) : null;
  };

  const entries = [...costByTs.entries()];
  // An entry we KNOW exists but cannot attribute makes this plan's arm cost unknown — dropping it
  // would understate the arm (the very bug the arm-scoped sum was added to fix), and assigning it
  // would fabricate. Same "never a partial total presented as a total" rule as the check below.
  if (entries.some(([ts]) => armAt(ts) === null)) return unknown;
  const contributing = entries.filter(([ts]) => armAt(ts) === want);
  // A plan with no cost entry for this arm (all outside the scanned window, or every stamp
  // predating the specCost key) keeps the "don't know" shape — never a confident 0.
  if (!contributing.length) return unknown;
  // NEVER a partial total: one unresolved entry in this arm makes the whole sum unknown.
  if (contributing.some(([, e]) => !e.costKnown || !Number.isFinite(e.costTokens))) return unknown;
  return {
    costKnown: true,
    costTokens: contributing.reduce((sum, [, e]) => sum + e.costTokens, 0),
    // A caveat flag, so it survives aggregation: if ANY contributing pass was its session's
    // first stamp, the total carries that session's pre-spec-pass preamble and trip 3 must be
    // able to exclude or caveat the row.
    costFirstInSession: contributing.some(([, e]) => e.costFirstInSession),
  };
}

// Everything the readout knows about ONE plan. `specTs === null` means the stamp commit is outside
// the available history — the plan still counts in its arm's N, but every FROM-SPEC measure
// (bounces, time-to-land) is unknowable for it and is reported as such rather than as zero. That
// distinction is the whole reason this returns `bouncesKnown` instead of just `bounces`.
//
// `costByTs` (plan 3609 E3, optional) is `git.costByPlanTs.get(id)` — this plan's own
// `Map<stampCommitTs, {costKnown, costTokens, costFirstInSession}>` from `buildCostDeltas`.
//
// Review round 1 finding [0]: a single `costByTs.get(specTs)` was WRONG, because the premise
// that "specReviewBy and specCost are always written together, so specTs names the cost commit
// too" holds for the WRITE but not for the READ. Both scanners credit only a commit whose own
// diff hunk ADDS the key — so a plan RE-spec-passed at the same tier (bounced, then specced
// again at `fable-5/high`) writes a byte-identical `specReviewBy` line, which produces NO
// specReviewBy hunk and therefore no second stamp event, while `specCost` genuinely changed and
// DOES produce a second cost event. Looking up the earliest arm-matching ts alone silently drops
// that re-pass's cost — understating exactly the bounced-and-re-specced population trip 3 is
// pre-registered to correlate cost against.
//
// So cost is attributed by ARM, not by a single timestamp: each cost entry is credited to the
// arm in effect at its own commit (the latest specReviewBy event at or before it), and this row
// reports the SUM over the entries matching this plan's current arm. Three bounds: a later
// DIFFERENT-arm re-spec is never folded in; one unresolved entry makes the TOTAL unknown
// (`costKnown: false`, `costTokens: null`) rather than a partial sum presented as a total; and an
// entry with NO preceding stamp event is never guessed onto the current arm — it too makes the
// total unknown (round-2 review finding). All three are the same "never average over unknowns"
// rule, applied to the sum itself.
export function rollupPlan({
  id,
  stamps,
  timeline = [],
  specTs = null,
  telemetry = [],
  costByTs = null,
  specEvents = [],
}) {
  const arm = parseArmLabel(stamps.specReviewBy);
  const { costKnown, costTokens, costFirstInSession } = rollupArmCost({
    costByTs,
    specEvents,
    currentSpecReviewBy: stamps.specReviewBy,
  });
  const landed = stamps.folder === ARCHIVE_FOLDER;
  const postSpec = specTs === null ? [] : timeline.filter((e) => e.ts >= specTs);
  const bounceEvents = postSpec.filter((e) => BOUNCE_FOLDERS.includes(e.folder));
  // gpt-review finding [5]: the LAST archival, not the first. A plan archived, re-opened and
  // re-archived would otherwise be timed to a landing that was subsequently undone — and `landed`
  // is read off the plan's CURRENT folder, so the two would be describing different events.
  const archiveEvent = [...timeline].reverse().find((e) => e.folder === ARCHIVE_FOLDER);
  const timeToLandHours =
    landed && specTs !== null && archiveEvent && archiveEvent.ts >= specTs
      ? +((archiveEvent.ts - specTs) / 3600).toFixed(2)
      : null;

  // Worst verdict across every session that touched the plan — PASS < NITS < BUGS-FOUND, the same
  // ordering plan 3004 work item B's join used, so the two readouts stay comparable.
  const order = { PASS: 0, NITS: 1, 'BUGS-FOUND': 2 };
  let verdict = null;
  let findingsTotal = null;
  for (const rec of telemetry) {
    if (
      rec.reviewVerdict &&
      (verdict === null || (order[rec.reviewVerdict] ?? -1) > (order[verdict] ?? -1))
    ) {
      verdict = rec.reviewVerdict;
    }
    if (rec.findingsTotal !== null && rec.findingsTotal !== undefined) {
      findingsTotal = (findingsTotal ?? 0) + rec.findingsTotal;
    }
  }

  return {
    id,
    arm,
    folder: stamps.folder,
    landed,
    priority: stamps.priority ?? null,
    execModel: stamps.execModel ?? null,
    subject: subjectPrefix(stamps.path),
    specTs,
    specWeek: specTs === null ? null : isoWeekKey(specTs),
    bouncesKnown: specTs !== null,
    bounces: bounceEvents.length,
    bounceFolders: bounceEvents.map((e) => e.folder),
    postSpecTransitions: postSpec.length,
    timeToLandHours,
    reviewVerdict: verdict,
    findingsTotal,
    hasTelemetry: telemetry.length > 0,
    costKnown,
    costTokens,
    costFirstInSession,
  };
}

// The repo's plan-name convention is `<id>-[FABLE-]<Subject>-<slug>` (Pipe / DQ / App / Infra /
// Biz / Coord / UI). The subject is the drift axis that matters most: if the operator's ad-hoc
// random assignment quietly gave all the Pipe plans xhigh, the arms are not comparable, and that
// is exactly the confound ruling 1 made binding on this readout.
// gpt-review finding [16]: this used to re-encode `<id>-(FABLE-)?<Category>-<rest>.md` as its own
// regex. `parsePlanBasename` (batches-view.mjs) is the ONE parser for that convention — it routes
// the id rule through `planIdOf` and treats `FABLE-` as a model segment via the shared
// `hasFableSegment` helper, so a change to the filename convention lands in one place. It reports
// an unparseable name as category `'?'`; this seam maps that back to `null`, the "no subject"
// value the drift table already renders as a blank.
export function subjectPrefix(planPath) {
  if (!planPath) return null;
  const base = String(planPath).split(/[\\/]/).pop() || '';
  const { category } = parsePlanBasename(base);
  return category && category !== '?' ? category : null;
}

export function isoWeekKey(ts) {
  const d = new Date(ts * 1000);
  const day = (d.getUTCDay() + 6) % 7; // Monday = 0
  const monday = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day));
  return monday.toISOString().slice(0, 10);
}

// --- aggregation ------------------------------------------------------------

function armKey(arm) {
  if (!arm) return '(no stamp)';
  if (!arm.declared)
    return arm.raw.toLowerCase() === 'undeclared' ? 'undeclared' : `(unparsed: ${arm.raw})`;
  return `${arm.model}/${arm.effort}`;
}

function emptyCell(key) {
  return {
    key,
    plans: 0,
    landed: 0,
    withTelemetry: 0,
    verdicts: { PASS: 0, NITS: 0, 'BUGS-FOUND': 0 },
    findingsSum: 0,
    findingsCount: 0,
    bounceKnownPlans: 0,
    bouncedPlans: 0,
    bounceEvents: 0,
    postSpecMoves: 0,
    timeToLandSum: 0,
    timeToLandCount: 0,
    // plan 3609 E3: `plansWithCost` sits ALONGSIDE `plans` (the coverage denominator), never
    // replacing it — a cell whose cost coverage is partial must say so, not silently average
    // over the plans it doesn't know the cost of.
    plansWithCost: 0,
    costTokensSum: 0,
    costFirstInSessionPlans: 0,
    subjects: {},
    priorities: {},
    weeks: {},
  };
}

function addToCell(cell, row) {
  cell.plans++;
  if (row.landed) cell.landed++;
  if (row.hasTelemetry) cell.withTelemetry++;
  if (row.reviewVerdict && cell.verdicts[row.reviewVerdict] !== undefined)
    cell.verdicts[row.reviewVerdict]++;
  if (row.findingsTotal !== null) {
    cell.findingsSum += row.findingsTotal;
    cell.findingsCount++;
  }
  if (row.bouncesKnown) {
    cell.bounceKnownPlans++;
    cell.bounceEvents += row.bounces;
    cell.postSpecMoves += row.postSpecTransitions;
    if (row.bounces > 0) cell.bouncedPlans++;
  }
  if (row.timeToLandHours !== null) {
    cell.timeToLandSum += row.timeToLandHours;
    cell.timeToLandCount++;
  }
  // plan 3609 E3: NEVER averaged over unknowns — only a row with a known delta contributes to
  // the sum, and `plansWithCost` (not `plans`) is the divisor finalizeCell uses below.
  if (row.costKnown) {
    cell.plansWithCost++;
    cell.costTokensSum += row.costTokens;
    if (row.costFirstInSession) cell.costFirstInSessionPlans++;
  }
  if (row.subject) cell.subjects[row.subject] = (cell.subjects[row.subject] || 0) + 1;
  if (row.priority) cell.priorities[row.priority] = (cell.priorities[row.priority] || 0) + 1;
  if (row.specWeek) cell.weeks[row.specWeek] = (cell.weeks[row.specWeek] || 0) + 1;
}

function finalizeCell(cell) {
  const reviewed = cell.verdicts.PASS + cell.verdicts.NITS + cell.verdicts['BUGS-FOUND'];
  return {
    ...cell,
    reviewedPlans: reviewed,
    bugsRate: reviewed ? +(cell.verdicts['BUGS-FOUND'] / reviewed).toFixed(2) : null,
    cleanPassRate: reviewed ? +(cell.verdicts.PASS / reviewed).toFixed(2) : null,
    findingsPerPlan: cell.findingsCount
      ? +(cell.findingsSum / cell.findingsCount).toFixed(1)
      : null,
    bounceRate: cell.bounceKnownPlans
      ? +(cell.bouncedPlans / cell.bounceKnownPlans).toFixed(2)
      : null,
    bouncesPerPlan: cell.bounceKnownPlans
      ? +(cell.bounceEvents / cell.bounceKnownPlans).toFixed(2)
      : null,
    postSpecMovesPerPlan: cell.bounceKnownPlans
      ? +(cell.postSpecMoves / cell.bounceKnownPlans).toFixed(2)
      : null,
    landRate: cell.plans ? +(cell.landed / cell.plans).toFixed(2) : null,
    medianlessAvgTimeToLandHours: cell.timeToLandCount
      ? +(cell.timeToLandSum / cell.timeToLandCount).toFixed(1)
      : null,
    // plan 3609 E3: divided by `plansWithCost` (the KNOWN subset), never by `plans` — the same
    // never-average-over-unknowns shape as bounceRate/bouncesPerPlan above.
    avgCostTokensPerPlan: cell.plansWithCost
      ? Math.round(cell.costTokensSum / cell.plansWithCost)
      : null,
  };
}

export function aggregate(rows) {
  const cells = new Map();
  for (const row of rows) {
    const key = armKey(row.arm);
    if (!cells.has(key)) cells.set(key, emptyCell(key));
    addToCell(cells.get(key), row);
  }
  return [...cells.values()].map(finalizeCell).sort((a, b) => b.plans - a.plans);
}

export function buildReport({ stampsById, telemetryByPlan, git, now }) {
  const rows = [];
  // `git.costByPlanTs || new Map()` (not a bare `git.costByPlanTs.get(...)`): older `git`
  // fixtures — this file's own pre-3609 tests included — construct the object by hand without
  // this field, and buildReport must keep working against them rather than throwing on an
  // undefined `.get`.
  const costByPlanTs = git.costByPlanTs || new Map();
  for (const [id, stamps] of Object.entries(stampsById)) {
    if (!stamps.specReviewBy) continue;
    rows.push(
      rollupPlan({
        id,
        stamps,
        timeline: git.timelines.get(id) || [],
        specTs: specTsForArm(git.specStampTs.get(id), stamps.specReviewBy),
        telemetry: telemetryByPlan.get(id) || [],
        costByTs: costByPlanTs.get(id) || null,
        // The raw stamp events, not just the one timestamp specTsForArm distilled: rollupArmCost
        // needs them to tell which arm was in force at each cost commit (review round 1 [0]).
        specEvents: git.specStampTs.get(id) || [],
      }),
    );
  }
  const cells = aggregate(rows);
  const declared = rows.filter((r) => r.arm?.declared);
  // A ruled arm with NO observations must be stated, never merely absent: an arm that produced no
  // rows and an arm that was never assigned render identically as a missing table row, and the
  // difference is the whole reason `max` is still in the arm set (plan 3047 ruling 2 kept it
  // despite small n). Silence here would read as "max was measured and was unremarkable".
  const observedTiers = new Set(declared.map((r) => r.arm.effort));
  const emptyRuledTiers = RULED_EFFORT_TIERS.filter((t) => !observedTiers.has(t));
  return {
    emptyRuledTiers,
    generatedAt: new Date(now ?? Date.now()).toISOString(),
    history: {
      oldestCommitIso: git.historyOldestTs
        ? new Date(git.historyOldestTs * 1000).toISOString()
        : null,
      timelineCommits: git.timelineCommitCount,
      stampCommits: git.stampCommitCount,
      plansWithUnknownSpecTime: rows.filter((r) => !r.bouncesKnown).length,
    },
    totals: { stampedPlans: rows.length, declaredPlans: declared.length },
    cells,
    rows: rows.sort((a, b) => Number(a.id) - Number(b.id)),
  };
}

// --- telemetry --------------------------------------------------------------

// Reuse mine-sonnet-lane-executor-telemetry.mjs through its PUBLISHED `--json` CLI, not by
// importing internals it does not export (its per-session record build lives inside `main()`).
// Spawning is the honest seam here: it keeps ONE implementation of the session-doc/findings-sidecar
// parse, and a change to that miner's output shows up here as a shape error rather than as two
// quietly disagreeing readouts — the failure mode this repo retires everywhere else.
export function loadTelemetry({ since, exec = execFileSync, cwd = REPO_ROOT } = {}) {
  const out = exec(
    process.execPath,
    [
      path.join(cwd, 'scripts', 'mine-sonnet-lane-executor-telemetry.mjs'),
      '--json',
      ...(since ? ['--since', since] : []),
    ],
    { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const parsed = JSON.parse(String(out));
  const byPlan = new Map();
  for (const rec of parsed.records || []) {
    if (!rec.planId) continue;
    if (!byPlan.has(rec.planId)) byPlan.set(rec.planId, []);
    byPlan.get(rec.planId).push(rec);
  }
  return byPlan;
}

// --- rendering --------------------------------------------------------------

function pct(v) {
  return v === null || v === undefined ? '—' : v.toFixed(2);
}
function num(v) {
  return v === null || v === undefined ? '—' : String(v);
}
function mix(obj, limit = 4) {
  const entries = Object.entries(obj).sort((a, b) => b[1] - a[1]);
  if (!entries.length) return '—';
  return entries
    .slice(0, limit)
    .map(([k, v]) => `${k} ${v}`)
    .join(', ');
}

export function renderMarkdown(report) {
  const L = [];
  L.push('# Plan 3047 — spec-pass effort arms: prospective readout');
  L.push('');
  L.push(
    `**Generated:** ${report.generatedAt} · **Stamped plans:** ${report.totals.stampedPlans} (declared ${report.totals.declaredPlans}) · **Status:** HYPOTHESES, NOT VERDICTS.`,
  );
  L.push('');
  L.push('## Method');
  L.push('');
  L.push(
    '- **Arm label:** the `specReviewBy: <model>/<effort>` frontmatter stamp (plan 3004 work item A). The model half is normalized (`fable`/`fable-5`/`claude-fable-5` are one model); the effort half is never rewritten.',
  );
  L.push(
    `- **Assignment:** the operator chooses effort ad-hoc-randomly among ${RULED_EFFORT_TIERS.join('/')} (ruling 2026-08-09, widened to admit \`medium\` by plan 3302 ruling R5, 2026-09-01). NOT a guaranteed-drift-free randomization — see the drift table and caveat 1.`,
  );
  L.push(
    `- **Outcomes:** review verdict/findings from \`mine-sonnet-lane-executor-telemetry.mjs --json\` (the plan-2346 seams); lifecycle bounces and time-to-land from git history over \`${PLANS_PATHSPEC}\` (${report.history.timelineCommits} commits, oldest ${report.history.oldestCommitIso}).`,
  );
  L.push(
    `- **Bounce definition:** a post-spec move into ${BOUNCE_FOLDERS.map((f) => `\`${f}/\``).join(', ')}. \`waiting-blocked/\`, \`waiting-date/\` and \`waiting-trip/\` are excluded — they encode an external dependency no spec-pass effort could have removed.`,
  );
  if (report.history.plansWithUnknownSpecTime) {
    L.push(
      `- **Coverage caveat:** ${report.history.plansWithUnknownSpecTime} stamped plan(s) have no spec-stamp commit inside the available history; they count in their arm's N but are excluded from every from-spec measure (bounce rate, time-to-land).`,
    );
  }
  L.push('');
  if (report.emptyRuledTiers.length) {
    L.push(
      `- **Ruled arms with ZERO observations:** ${report.emptyRuledTiers.map((t) => `\`${t}\``).join(', ')} — assigned in the ruled arm set but never stamped in this window, so no row below is a \`${report.emptyRuledTiers[0]}\` row. Absence of a row is not a null result.`,
    );
  }
  L.push('');
  L.push('## Axis 1 — arm vs outcome');
  L.push('');
  L.push(
    '| Arm | Plans | Landed | Land rate | Reviewed | PASS | NITS | BUGS-FOUND | Bugs rate | Clean-pass rate | Findings/plan | Bounced n/N | Bounce rate | Post-spec moves/plan | Avg h to land | Cost known n/N | Avg cost tokens/plan |',
  );
  L.push(
    '| --- | ----: | -----: | --------: | -------: | ---: | ---: | ---------: | --------: | --------------: | ------------: | ----------: | ----------: | -------------------: | ------------: | --------------: | --------------------: |',
  );
  for (const c of report.cells) {
    L.push(
      `| ${c.key} | ${c.plans} | ${c.landed} | ${pct(c.landRate)} | ${c.reviewedPlans} | ${c.verdicts.PASS} | ${c.verdicts.NITS} | ${c.verdicts['BUGS-FOUND']} | ${pct(c.bugsRate)} | ${pct(c.cleanPassRate)} | ${num(c.findingsPerPlan)} | ${c.bouncedPlans}/${c.bounceKnownPlans} | ${pct(c.bounceRate)} | ${num(c.postSpecMovesPerPlan)} | ${num(c.medianlessAvgTimeToLandHours)} | ${c.plansWithCost}/${c.plans} | ${num(c.avgCostTokensPerPlan)} |`,
    );
  }
  L.push('');
  L.push('## Axis 2 — assignment drift (ruling 1 makes this binding)');
  L.push('');
  L.push('| Arm | Plans | Subject mix | Priority mix | Spec week mix |');
  L.push('| --- | ----: | ----------- | ------------ | ------------- |');
  for (const c of report.cells) {
    L.push(
      `| ${c.key} | ${c.plans} | ${mix(c.subjects)} | ${mix(c.priorities)} | ${mix(c.weeks)} |`,
    );
  }
  L.push('');
  return L.join('\n');
}

// --- CLI --------------------------------------------------------------------

// gpt-review findings [13]/[17]: this hand-rolled loop silently swallowed an unknown flag and a
// missing value, so `--sinse 2026-08-01` produced a confident readout over the DEFAULT window while
// looking like it had honored the request. `parseFlags` is the repo's one strict CLI parser;
// `requireValues` turns a valueless `--since` into a throw rather than an `undefined` that reads as
// "no window given".
//
// `--root` is GONE (findings [7]/[8]/[9]/[12]): it retargeted only the plan-file walk, while
// `mineGitEvents` and `loadTelemetry` stayed pinned to this repo — so aiming it at another tree
// silently joined THAT tree's plans to THIS repo's outcomes and reported the result as a readout.
// This miner is inherently repo-rooted (it mines this repo's git history and session docs), so the
// honest fix is to not offer the option at all rather than to thread a root nothing else honors.
export function parseArgs(argv) {
  const { flags } = parseFlags(argv, {
    label: 'mine-spec-pass-effort-arms',
    boolean: ['json'],
    value: ['since'],
    requireValues: true,
    positionals: false,
  });
  // Round-2 finding [9]: `requireValues` catches a value missing off the END of argv, but
  // `--since --json` still consumed `--json` AS the date — so the window silently became the
  // literal string "--json" and `--json` itself was lost. A `--since` that is not a date is always
  // a mistake, and this miner's whole output is scoped by it.
  //
  // Round-3 findings [1]-[5]: the shape test alone let an impossible calendar date (`2026-13-45`)
  // through, and that reaches the telemetry miner's window filter, where it fails SILENTLY rather
  // than loudly. Round-trip through Date so the calendar has to accept it too.
  if (flags.since !== undefined) {
    const s = String(flags.since);
    // `.toISOString()` THROWS on an invalid Date, so the validity test has to come first — checking
    // it via the round-trip alone turns a bad flag into a raw RangeError instead of this message.
    const d = new Date(`${s}T00:00:00Z`);
    const real =
      /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s);
    if (!real) {
      throw new Error(
        `mine-spec-pass-effort-arms: --since expects a real YYYY-MM-DD date, got "${s}"`,
      );
    }
  }
  return { json: flags.json === true, since: flags.since };
}

export function main(argv = process.argv.slice(2), { log = console.log } = {}) {
  const args = parseArgs(argv);
  const stampsById = collectPlanStamps({ includeArchive: true });
  const git = mineGitEvents();
  const telemetryByPlan = loadTelemetry({ since: args.since });
  const report = buildReport({ stampsById, telemetryByPlan, git });

  // The shallow-clone guard promised in the header. A clone whose history starts AFTER the newest
  // spec stamp would report every plan as never-bounced — a clean-looking lie. Refuse loudly.
  const knownSpecTimes = report.rows.filter((r) => r.bouncesKnown).length;
  if (report.totals.stampedPlans > 0 && knownSpecTimes === 0) {
    throw new Error(
      'mine-spec-pass-effort-arms: git history contains no spec-stamp commit for any stamped plan — ' +
        'this is almost certainly a SHALLOW clone, and every from-spec measure would read as zero. ' +
        'Deepen first: git fetch --shallow-since=<date before the first stamp> origin master',
    );
  }

  log(args.json ? JSON.stringify(report, null, 2) : renderMarkdown(report));
  return report;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main();
}
