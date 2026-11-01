// scripts/coord/land/preflight.mjs — the land spine's preflight checks and its marker readers:
// the worktree-state preflight (`preflight`: no orphaned merge/rebase, a clean tree, the branch
// pushed so that origin/<branch> IS the local HEAD, no project-guarded content (the plugin's
// worktree-branch commit guard) riding the branch), the shared-main-tree health-guard retry, the
// review/findings/conclusion/doc-checkpoint marker readers every seam reads, the seam-time patch-id repin, and the marker-status table a seam halt
// prints.
//
// plan 5282: a merge-only land. The `--prep` keep-hot pass, the speculative stack, the spine-rebase
// resume, the rebased-but-unpushed recovery and the re-sha tip re-proof (repinAndReprove) are
// deleted with the rebase machinery — the land never moves the branch, so the tip preflight reads
// is the tip that merges. The seam-time repin stays: an author who rebased by hand gets a
// patch-id-identical marker re-pinned without a fresh review.
import { noLogicDelta } from '../done-worktree-lib.mjs';
import { readFileSync, lstatSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { commitPatchIds, catchUpDrift, fetchOriginBeforePatchId } from '../land-lib.mjs';
import { landDeps } from './deps.mjs';
import { GIT_MAXBUFFER } from '../coord-git.mjs';
import { currentPlanIo } from '../plan-store-ref.mjs';
import { loadCoordConfig } from '../coord-config.mjs';
import { wikiSubjectPatterns } from '../wiki-checkpoint.mjs';
import { gitRepoIsolatedEnv } from '../child-env.mjs';
// dequeueForRework is emitReworkHaltWithRelease's slot release.
import { dequeueForRework } from './queue.mjs';
import { landSyncTimeout } from './deadline.mjs';
import {
  isAncestor,
  originMasterTip,
  worktreeHeadSha,
  worktreeMutationKind,
  remoteBranchTip,
} from './rebase-sync.mjs';
// plan 4042 T2: markerSourceEntry's pure selection and sessionDocCandidates' origin-first read
// reach scripts/coord/review-markers.mjs directly (Rule 3: a coord/** sibling).
import { pickMarkerSourceEntry, originFirstCandidates } from '../review-markers.mjs';

// plan 4066 task 0: the member-level container-read manifest for this module — every
// `D.<group>.<member>` / `landDeps().<group>.<member>` read this file makes, grouped and sorted.
// Nothing in this file asserts it: container-manifest.mjs imports it alongside its eight siblings
// and asserts all nine, ONCE, from done-worktree.mjs right after bindLandDeps() binds the real
// container — see that aggregator's own header for why the assertion lives there instead of here
// (an entry-point assertion in each module would import deps.mjs's own landDeps()/requireDeps()
// back into a module deps.mjs itself has no knowledge of needing, which is fine, but gains nothing
// nine separate call sites don't already get from one). container-manifest.test.mjs's parity test
// keeps this manifest honest against the source below — a manifest can neither lag a new read nor
// carry a stale one. Generated, not hand-typed (a hand copy drifts silently): regenerate with the
// same scanner on a real change to this file's container reads.
export const CONTAINER_READS = Object.freeze({
  L: Object.freeze([
    'MARKER_FAMILIES',
    'SEAM',
    'filterPreflightDirty',
    'findingsSidecarPath',
    'isSeedOnlyDelta',
    'parseConclusionMarker',
    'parseFindingsRecord',
    'parseMarkerAny',
    'parseMarkerCurrent',
    'parseReviewMarkerFull',
    'parseWikiMarker',
    'planIdInTree',
    'reworkDequeuedNote',
    'sidecarOwnedBy',
  ]),
  dry: Object.freeze([
    'findings',
    'remoteBranchTip',
    'repin',
    'reviewProvenance',
    'reviewVerdict',
    'wikiDecision',
  ]),
  env: Object.freeze(['DRY']),
  landLib: Object.freeze(['rangePatchIdOnce']),
  spawn: Object.freeze(['run']),
  spine: Object.freeze([
    'emitSeam',
    'findSessionFile',
    'gitDeltaFiles',
    'resolveSeedShardDirAtMergeBase',
    'resolveSessionEntryChain',
    'sweepCheckpointOnWorktreeBranch',
  ]),
});

// plan 5282: the retained-entry heartbeat (armRetainedEntryHeartbeat and its tick, retry and
// AT_HEAD-stamp constants) is gone with the pre-queue gate phase it kept a queue slot alive through.

// The ONE best-effort origin/master fetch a marker re-pin set shares (plan 2042 / 3447), factored
// out (plan 3972 F3) so the SEAM-TIME repin sites in phasePreflight (the 2.5 review seam, the
// 2.67 conclusion gate, the 2.68 wiki checkpoint — core-noun-ok: the three real marker-family
// seam sites this closure serves) can take the same one-fetch-then-`--no-fetch`
// shape instead of each child fetching the same ref on its own. Offline ⇒ each repin degrades to
// its stricter stale-ref view (a stale ref only ever REFUSES a re-pin, never accepts one).
// Returns true when the ref was actually refreshed (DRY counts as refreshed: there is nothing to
// fetch), false on a failed fetch — so a memoizing caller can retry rather than remember a miss.
export function fetchOriginMasterForRepin(
  wtPath,
  { run: _run = landDeps().spawn.run, dry = landDeps().env.DRY } = {},
) {
  if (dry) return true;
  try {
    _run('git', ['-C', wtPath, 'fetch', '--quiet', 'origin', 'master']);
    return true;
  } catch {
    return false; // offline — each repin degrades to its stricter stale-ref view
  }
}

// plan 3972 F3: a lazily-fetching repin for the seam-time sites. The three seams run in ONE
// synchronous preflight span with nothing moving origin/master between them that a second fetch
// would need to see, so the FIRST seam that actually attempts a repin pays the one fetch and the
// rest reuse it; a preflight where no marker is stale fetches nothing at all. Returns the same
// {repinned, rework} shape as tryMarkerRepin.
// Only a SUCCESSFUL fetch is memoized (gpt-review 3972 r1 finding ae368a): a transient miss at the 2.5
// seam must not leave the 2.67 / 2.68 seams reading the stale ref with no retry — a stale ref only
// ever REFUSES a re-pin, but three needless refusals from one blip is the halt this closure
// exists to avoid. Exported with its collaborators injectable so the memo is unit-testable.
export function makeSeamTimeMarkerRepin(
  wtPath,
  { fetch = fetchOriginMasterForRepin, repin = tryMarkerRepin } = {},
) {
  let fetched = false;
  return (script) => {
    if (!fetched) fetched = fetch(wtPath) === true;
    return repin(wtPath, script, { noFetch: true });
  };
}

// recordedVerdict (plan 337): the worktree's handoff session entry may carry a
// `Review: PASS|NITS|BUGS-FOUND @ <sha>` marker written at review time. Honor it ONLY
// when the marker's <sha> is the CURRENT branch HEAD — parseReviewMarker's staleness
// guard — so a clean review recorded earlier lets the land skip the REVIEW_NEEDED
// seam, while a review of an older tip (commits added since) still re-reviews.
// Returns 'PASS'|'NITS'|'BUGS-FOUND'|null; null (no marker / stale / unreadable /
// single-file layout) ⇒ reviewSeam decides (today's halt-then-/code-review path).
// plan 1286: candidate contents of a session doc, freshest-first — the fetched origin ref
// (record-review's routed default lands there without necessarily advancing MAIN), then MAIN's
// working tree (--no-push / offline records exist only there). Callers try each candidate and
// keep the first that yields a valid (sha-current) parse, so neither source can shadow a
// current marker recorded via the other.
// plan 4021 review round 2 (4dbea7): the shared originFirstCandidates. `strict` (marker SOURCE
// selection only) throws on any failure other than a genuine absence, so the picker halts on it.
function sessionDocCandidates(MAIN, rel, { strict = false } = {}) {
  const D = landDeps();
  return originFirstCandidates(
    () => D.spawn.run('git', ['-C', MAIN, 'show', `origin/master:${rel}`]),
    () => readFileSync(`${MAIN}/${rel}`, 'utf8'),
    // review round 3 (4fcf38/2a36b2): the lstat tells a missing file from a dangling symlink
    { strict, probeTree: () => lstatSync(`${MAIN}/${rel}`) },
  );
}

// plan 1528 A1: mechanize the marker re-pin after a pure rebase. A rebase re-shas the
// branch tip, so the sha-pinned Review/Wiki markers go stale (core-noun-ok: the real family
// names) and the next invocation
// halts (REVIEW_NEEDED / WIKI_CHECKPOINT — core-noun-ok: the real seam names this cites) for
// what is pure bookkeeping —
// the plan-1450 incident halted for it TWICE in one land. record-review/record-wiki `repin` own the
// gate (core-noun-ok: record-wiki.mjs is the real sibling script named alongside record-review.mjs)
// (patch-id-identical vs origin/master ⇒ re-record mechanically; differ ⇒ refuse):
// this wrapper just shells them from INSIDE the worktree (their plan-1105 branch guard
// requires it) and classifies the outcome. Returns:
//   { repinned: true }                 marker now pins HEAD (or already did)
//   { repinned: false, rework: true }  patch-ids DIFFER — the branch content changed
//                                      (Phase B's requeue trip reads this arm)
//   { repinned: false, rework: false } nothing to re-pin / gate uncomputable / error —
//                                      fall through to today's halt
// Best-effort by design: ANY failure degrades to the pre-1528 behavior (halt to session).
function tryMarkerRepin(wtPath, script, { noFetch = false } = {}) {
  const D = landDeps();
  // DRY test hook (mirrors DW_FAKE_DIFF): DW_FAKE_REPIN=ok|rework drives the two
  // interesting arms deterministically; unset ⇒ plain not-repinned (today's behavior).
  if (D.env.DRY) {
    if (D.dry.repin() === 'ok') return { repinned: true };
    return { repinned: false, rework: D.dry.repin() === 'rework' };
  }
  try {
    // noFetch: the caller (repinAndReprove, or the plan-3972 seam-time closure from
    // makeSeamTimeMarkerRepin) already freshened origin/master once for the whole marker set
    // (plan 2042) — skip the per-subprocess best-effort fetch.
    D.spawn.run('node', [`scripts/${script}`, 'repin', ...(noFetch ? ['--no-fetch'] : [])], {
      cwd: wtPath,
    });
    return { repinned: true };
  } catch (e) {
    return { repinned: false, rework: e && e.status === 4 };
  }
}

// `seedShardDir` defaults to that configured value (core-noun-ok: names the real parameter below),
// so this predicate uses the SAME vocabulary as every other seed matcher instead of its own
// literal (core-noun-ok: names the real, project-configured coord.config.json key every caller
// keys on; gpt-review 9bd383). See resolveSeedShardDir's header (core-noun-ok: names the real
// function) for the null-disables contract.
// plan 4057 defect 4: the default is the MERGE-BASE read, not the branch checkout's own
// coord.config.json. Both call sites below (the marker-status table and the review-carry decision
// it predicts) take this default deliberately — a table that predicted the gate against a
// different shard root (core-noun-ok: `seedShardDir` is the real parameter below) than the gate
// itself uses would announce a carry the gate then refuses, or the reverse. The branch-config
// reader (core-noun-ok: `resolveSeedShardDir` is the real sibling function) stays exported for any
// caller that genuinely wants the BRANCH's own configured value; at the time of this change the
// review carry was its only consumer.
export function makeSeedOnlyDelta(
  wtPath,
  seedShardDir = landDeps().spine.resolveSeedShardDirAtMergeBase(wtPath),
) {
  const D = landDeps();
  const cache = new Map();
  const compute = (recordedSha, currentSha) => {
    const key = `${recordedSha}..${currentSha}`;
    if (cache.has(key)) return cache.get(key);
    // The EXISTING X..Y reader (gpt-review c8392e) — not a second `git diff --name-only` shell with
    // its own error/DRY handling. It returns null on a failed diff, which isSeedOnlyDelta reads as
    // "not seed-only" (core-noun-ok: isSeedOnlyDelta is the real exported predicate this sentence
    // describes) (the strict sha/patch-id rule stands), and honours DW_FAKE_LANDED_DELTA under
    // --dry-run exactly as the land-delta callers do.
    const paths = D.spine.gitDeltaFiles(wtPath, recordedSha, currentSha);
    const result = {
      ok: D.L.isSeedOnlyDelta(paths, seedShardDir),
      count: Array.isArray(paths) ? paths.length : 0,
    };
    cache.set(key, result);
    return result;
  };
  const predicate = (recordedSha, currentSha) => compute(recordedSha, currentSha).ok;
  predicate.describe = (recordedSha, currentSha) => compute(recordedSha, currentSha);
  // plan 4668: existing findings callers carry both review identities without a call-site fork.
  predicate.reviewDeltaCarry = makeReviewDeltaCarry(wtPath);
  return predicate;
}

// plan 4415: the live-check twin of makeSeedOnlyDelta (core-noun-ok: the real sibling function) — a memoised `(recordedSha, currentSha) =>
// boolean` carry predicate (with a `.describe()` twin) for a marker family whose later commits
// cannot have changed what it covers. The core owns the git half and is project-blind: the
// recorded sha must be an ancestor of HEAD or have a patch-id-matched rebased copy whose
// pre-copy drift paths can be computed by catchUpDrift. Those paths join the copy..HEAD delta
// for classification. The delta must be computable (null is
// stale, the plan-3295 rule), and `classify(paths, wtPath)` — supplied by the project layer, since
// scripts/coord/ may not import the recipe mapper (docs/coord/scripts-layout.md Rule 3)
// — must report `{ ids: [], recipeFileEdited: false }`. A throwing classifier answers stale: this
// seam must not be the thing that breaks a land. `.describe()` also reports `ancestor` and
// `deltaKnown` so a stale message can say WHY without claiming a delta nobody computed. Under DRY
// the ancestor test answers true so DW_FAKE_LANDED_DELTA (gitDeltaFiles' own DRY hook) drives the
// test. `io` (optional, `{ isAncestor(a, b), rebasedCopy(a, b), catchUpDrift(a, b), deltaFiles(a, b) }`) replaces the spine's git half for
// a caller that runs outside the land (record-marker check, review dcf66c: no dep container there);
// plainGitDeltaCarryIo below is that half on bare git, same S1 rule.
// plan 5198 T2: `treeFallback` (opt-in, the liveCheck family only) answers a MISSING rebased copy
// (the branch was squashed or reworked after the check) with a content test instead of a stale
// verdict: the marker tree is diffed against the tip and fed to the same `classify`. A failed
// lookup still stays stale, and the families that do not opt in keep the fail-closed rule.
export function makeDeltaCarry(wtPath, classify, io = null, { treeFallback = false } = {}) {
  let gitIo = io;
  const spineIo = () => {
    const D = landDeps();
    return {
      isAncestor: (a, b) => {
        if (D.env.DRY) return true;
        try {
          D.spawn.run('git', ['-C', wtPath, 'merge-base', '--is-ancestor', a, b]);
          return true;
        } catch {
          return false;
        }
      },
      rebasedCopy: (a, b) => plainGitDeltaCarryIo(wtPath).rebasedCopy(a, b),
      catchUpDrift: (a, b) => catchUpDrift(wtPath, a, b),
      // DRY keeps the spine reader (its DW_FAKE_LANDED_DELTA hook drives the tests, and a faked
      // delta has no renames to detect); a real land reads through the SAME bare-git reader
      // record-marker check uses (review round 3, d2ade7/89fc0a: one reader, one tested path).
      deltaFiles: (a, b) =>
        D.env.DRY
          ? D.spine.gitDeltaFiles(wtPath, a, b)
          : plainGitDeltaCarryIo(wtPath).deltaFiles(a, b),
    };
  };
  const cache = new Map();
  const compute = (recordedSha, currentSha) => {
    const key = `${recordedSha}..${currentSha}`;
    if (cache.has(key)) return cache.get(key);
    gitIo ??= spineIo();
    const ancestor = gitIo.isAncestor(recordedSha, currentSha) === true;
    const result = {
      ok: false,
      ids: [],
      recipeFileEdited: false,
      count: 0,
      ancestor,
      deltaKnown: false,
      classifyFailed: false,
    };
    let deltaStart = ancestor ? recordedSha : null;
    if (!ancestor) {
      try {
        result.rebasedCopy = gitIo.rebasedCopy?.(recordedSha, currentSha) ?? null;
        result.catchUp = false;
        if (typeof result.rebasedCopy === 'string' && result.rebasedCopy) {
          const drift = gitIo.catchUpDrift?.(recordedSha, result.rebasedCopy);
          if (Array.isArray(drift)) {
            result.catchUp = true;
            result.drift = drift;
            deltaStart = result.rebasedCopy;
          }
        }
      } catch {
        // A failed lookup or proof leaves the marker stale.
        result.lookupFailed = true;
      }
      if (treeFallback && !result.lookupFailed && !result.rebasedCopy) {
        result.treeFallback = true;
        deltaStart = recordedSha;
      }
    }
    if (deltaStart) {
      const delta = gitIo.deltaFiles(deltaStart, currentSha);
      if (Array.isArray(delta)) {
        const paths = [...new Set([...(result.drift ?? []), ...delta])];
        result.deltaKnown = true;
        result.count = paths.length;
        try {
          const c = classify(paths, wtPath, { delta, drift: result.drift ?? [] }) ?? {};
          result.ids = Array.isArray(c.ids) ? c.ids : [];
          result.recipeFileEdited = c.recipeFileEdited === true;
          result.ok =
            Array.isArray(c.ids) && result.ids.length === 0 && c.recipeFileEdited === false;
        } catch {
          result.ok = false;
          result.classifyFailed = true;
        }
      }
    }
    cache.set(key, result);
    return result;
  };
  const safeCompute = (a, b) => {
    try {
      return compute(a, b);
    } catch {
      return { ok: false, lookupFailed: true };
    }
  };
  const predicate = (a, b) => safeCompute(a, b).ok;
  predicate.describe = safeCompute;
  return predicate;
}

// plan 4415 review round 2 (b63c61): the carry's delta lists BOTH sides of a rename, so a
// recipe-watched file moved to an unwatched path is still a touch (the spine's gitDeltaFiles keeps
// git's default rename detection, which lists only the destination). Round 3 (3f38c1, c42448):
// `-z` makes git emit each path verbatim and NUL-terminated — no octal quoting of a non-ASCII
// name, no newline ambiguity — so a recipe watch matches the real path.
const DELTA_CARRY_DIFF = ['diff', '--name-only', '--no-renames', '-z'];
function splitDeltaNames(out) {
  return String(out).split('\0').filter(Boolean);
}

// plan 4415 review dcf66c: makeDeltaCarry's git half on bare git, for a caller outside the land
// (no dep container). Any git failure reads as not-ancestor / unknown delta, i.e. stale.
export function plainGitDeltaCarryIo(wtPath) {
  const git = (args) =>
    execFileSync('git', ['-C', wtPath, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: GIT_MAXBUFFER,
      timeout: landSyncTimeout(), // plan 5397: capped at the armed land deadline
      env: gitRepoIsolatedEnv(),
    });
  return {
    branchPaths: () => {
      try {
        return splitDeltaNames(git([...DELTA_CARRY_DIFF, 'origin/master...HEAD']));
      } catch {
        return null;
      }
    },
    rebasedCopy: (a, b) => {
      let markerIds = commitPatchIds(wtPath, `${a}^!`);
      if (markerIds === null) {
        // Reuse plan 3447's bounded, non-fatal origin/master fetch policy.
        fetchOriginBeforePatchId(wtPath);
        markerIds = commitPatchIds(wtPath, `${a}^!`);
      }
      const markerId = Object.keys(markerIds ?? {}).find((id) => markerIds[id] === a);
      if (!markerId) return null;
      // An unavailable marker is a miss; a failed HEAD-side lookup is unknown,
      // so throw rather than report that its rebased copy is missing.
      let base;
      try {
        base = git(['merge-base', 'origin/master', b]).trim();
      } catch (cause) {
        throw new Error('rebased-copy lookup failed: merge-base', { cause });
      }
      const headIds = commitPatchIds(wtPath, `${base}..${b}`);
      if (headIds === null) throw new Error('rebased-copy lookup failed: HEAD patch-ids');
      return headIds[markerId] ?? null;
    },
    catchUpDrift: (a, b) => catchUpDrift(wtPath, a, b),
    isAncestor: (a, b) => {
      try {
        git(['merge-base', '--is-ancestor', a, b]);
        return true;
      } catch {
        return false;
      }
    },
    deltaFiles: (a, b) => {
      try {
        return splitDeltaNames(git([...DELTA_CARRY_DIFF, `${a}..${b}`]));
      } catch {
        return null;
      }
    },
  };
}

// plan 4668: the review carry also works outside the land dependency container.
export function classifyReviewDelta(paths, wtPath, { delta, drift, branchPaths } = {}) {
  branchPaths ??= plainGitDeltaCarryIo(wtPath).branchPaths();
  return {
    ids: noLogicDelta({ delta, drift, branchPaths, wtPath, existsSync }),
    recipeFileEdited: false,
  };
}

export function makeReviewDeltaCarry(wtPath, io = plainGitDeltaCarryIo(wtPath)) {
  return makeDeltaCarry(
    wtPath,
    (paths, root, parts) =>
      classifyReviewDelta(paths, root, { ...parts, branchPaths: io.branchPaths() }),
    io,
  );
}

// plan 4695 review aa89b8 + round 3: the subject-checkpoint family's classifier is the review one
// PLUS a refusal for every path that checkpoint itself can fire on. A review verdict cannot change on
// the committed dataset or on a test/README/fixture, but that checkpoint fires on a dataset change
// alone and on ANY path matching a configured subject pattern, whatever its extension. A SKIP
// recorded before such a change does not cover it. Anything else still carries.
export function classifyWikiDelta(paths, wtPath, parts = {}) {
  const c = classifyReviewDelta(paths, wtPath, parts);
  const { seedShardDir, seedLaneFile } = loadCoordConfig(wtPath);
  const subjects = wikiSubjectPatterns(wtPath);
  const seedPaths = paths.filter(
    (p) =>
      (seedShardDir && (p === seedShardDir || p.startsWith(`${seedShardDir}/`))) ||
      (seedLaneFile && p === seedLaneFile) ||
      subjects.some((rx) => rx.test(p)),
  );
  if (!seedPaths.length) return c;
  return { ...c, ids: Array.isArray(c.ids) ? [...c.ids, ...seedPaths] : c.ids };
}

export function makeWikiDeltaCarry(wtPath, io = plainGitDeltaCarryIo(wtPath)) {
  return makeDeltaCarry(
    wtPath,
    (paths, root, parts) =>
      classifyWikiDelta(paths, root, { ...parts, branchPaths: io.branchPaths() }),
    io,
  );
}

// plan 4415: the project layer's classifier per marker family (`familyKey` -> `classify`), filled
// once at module load by scripts/project/land-seams.mjs. The marker-status table below reads it so
// it and the seam's own `markerFamily.lookup` build the carry from the SAME classifier (plan 4057
// defect 4: a table that predicts a carry the gate refuses, or the reverse). An empty registry is
// the honest core-only answer: no family carries.
// `opts` are makeDeltaCarry's options for that family (plan 5198: liveCheck's treeFallback).
const DELTA_CARRY_CLASSIFIERS = new Map();
export function registerMarkerDeltaCarry(familyKey, classify, opts = {}) {
  DELTA_CARRY_CLASSIFIERS.set(familyKey, { classify, opts });
}

// plan 2042: ONE reader for every sha-pinned session-entry marker — resolve the newest
// session file referencing the slug, then walk sessionDocCandidates ORIGIN-FIRST with a
// working-tree fallback (plans 1403/1286: the record CLIs land markers via the disposable
// coord-checkout push, so MAIN's working tree can lag origin/master by exactly the
// marker-adding commit and would falsely re-trip the gate on a freshly-recorded verdict);
// the first candidate carrying a CURRENT marker wins, so neither source can shadow it.
// `parse(content, headSha)` is the family adapter (L.parseReviewMarker / parseWikiMarker /
// parseConclusionMarker — core-noun-ok: the three real per-family parser exports) — its return
// shape is that family's historical contract.
//
// plan 4021: `family` (an L.MARKER_FAMILIES entry) picks WHICH owned session entry is read —
// markerSourceEntry: the newest owned entry, unless it carries no marker of this family at all,
// in which case the newest OLDER owned entry that does. Validity is still decided below by the
// family parser against the current tip, so an older marker only counts while it pins this diff.
function recordedMarker(MAIN, slug, wtPath, handoffLayout, family, parse) {
  const D = landDeps();
  if (handoffLayout !== 'sessions') return null; // the marker convention is per-session-file
  const src = markerSourceEntry(MAIN, slug, handoffLayout, family);
  if (!src) return null;
  try {
    const headSha = D.spawn.run('git', ['-C', wtPath, 'rev-parse', 'HEAD']).trim();
    // plan 2743: HEAD's rebase-stable range patch-id, for the read-side fallback that lets a
    // marker survive a pure rebase without a re-pin commit. LAZY + memoized on purpose: a
    // marker whose sha already pins HEAD (the overwhelmingly common case) never calls this, so
    // the fast path spawns no extra git; a stale-sha marker computes it at most ONCE across
    // both session-doc candidates rather than per candidate.
    const headPatchId = D.landLib.rangePatchIdOnce(wtPath, headSha);
    for (const content of src.contents) {
      const v = parse(content, headSha, headPatchId);
      if (v) return v;
    }
    return null;
  } catch {
    return null; // rev-parse failure → fall through to the seam
  }
}

// plan 2086: staleness-blind read of every sha-pinned marker family (Review/Wiki/Conclusion;
// core-noun-ok: the three real MARKER_FAMILIES keys this module's own header declares generic)
// for `slug`, formatted as a small table naming each marker's own pinned sha and whether it
// currently matches HEAD — printed on a repin-refused halt so the session sees WHICH marker(s)
// are stale + their shas in one place, instead of the ambiguous "some marker needs a repin"
// the seam reasons gave before (the plan-1450/2086 hand-grep incident: two land attempts
// requeued with an identical arm string before the stale marker was found by hand-grepping
// the session file for `@ <sha>` lines). Best-effort: any read failure shows as "unknown"
// rather than throwing — this is diagnostic text, never a gate. Reads HEAD once and the
// session file's candidates (origin-first, working-tree fallback) once, reused across all
// three families — the pre-fix version called recordedMarker() per family, each paying its
// OWN redundant `git rev-parse HEAD` + `git show origin/master:…` + readFileSync (review
// finding: 4 rev-parse + 3 show + 3 read spawned to build a 3-line table). Row formatting
// is L.markerStatusRow — shared with record-marker.mjs's `check` so the two never disagree.
// plan 4021: the owned session entry a READ of ONE marker family consults — the pure selection
// is pickMarkerSourceEntry (scripts/coord/review-markers.mjs), fed the resolution chain and the
// origin-first session-doc view. Writes never come through here: record-*/repin keep targeting
// the newest owned entry. `read` is injectable so a multi-family caller can share one memo.
// Returns { path, contents, fallback } or null (single layout / no owned entry).
function markerSourceEntry(
  MAIN,
  slug,
  handoffLayout,
  family,
  read = (p) => sessionDocCandidates(MAIN, p, { strict: true }),
) {
  const D = landDeps();
  if (handoffLayout !== 'sessions') return null;
  const { sf, entries, anchored } = D.spine.resolveSessionEntryChain(MAIN, slug, handoffLayout);
  if (!sf) return null;
  // review 321957/0b3b0d: `anchored` tells the picker which ownership rule the newest copy must
  // meet; an unreadable or contested entry halts the family to "no marker" (the pre-4021 halt).
  // Review round 2: `entries` also carries the candidates the resolver dropped, as halt states.
  return pickMarkerSourceEntry(family, slug, entries, read, { anchored });
}

// plan 4415: the MARKER_FAMILIES key of a family object (identity lookup), or null.
function familyKeyOf(D, family) {
  return Object.keys(D.L.MARKER_FAMILIES).find((k) => D.L.MARKER_FAMILIES[k] === family) ?? null;
}

// plan 4415: the newest staleness-BLIND marker of `familyKey` for the slug (parseMarkerAny over the
// family's source entry — the status table's own two lines), or null. Diagnostic only: it feeds the
// stale-marker message, never a gate.
export function lastFamilyMarkerAny(MAIN, slug, handoffLayout, familyKey) {
  const D = landDeps();
  const family = D.L.MARKER_FAMILIES[familyKey];
  if (!family || handoffLayout !== 'sessions') return null;
  try {
    const src = markerSourceEntry(MAIN, slug, handoffLayout, family);
    for (const content of src ? src.contents : []) {
      const m = D.L.parseMarkerAny(family, content);
      if (m) return m;
    }
  } catch {
    // diagnostic text, never a gate
  }
  return null;
}

function markerStatusTable(MAIN, slug, wtPath, handoffLayout) {
  const D = landDeps();
  if (handoffLayout !== 'sessions') return '';
  let headSha;
  try {
    headSha = D.spawn.run('git', ['-C', wtPath, 'rev-parse', 'HEAD']).trim();
  } catch {
    return 'marker status: unknown (HEAD unresolvable)';
  }
  const sf = D.spine.findSessionFile(MAIN, slug, handoffLayout);
  if (!sf) return `marker status for ${slug}: unknown (no session entry found)`;
  // plan 4021: one memoized session-doc read per entry, shared by all three family rows (each
  // family may resolve to a different owned entry, but none is read twice).
  const docCache = new Map();
  const readDoc = (p) => {
    if (!docCache.has(p)) {
      try {
        docCache.set(p, sessionDocCandidates(MAIN, p, { strict: true }));
      } catch (e) {
        docCache.set(p, e); // memoize the failure too; the picker halts on the rethrow
      }
    }
    const got = docCache.get(p);
    if (got instanceof Error) throw got;
    return got;
  };
  // plan 2743: shared across all three family rows (and lazy), so the table costs at most one
  // `git patch-id` — and none at all when every marker already pins HEAD.
  const headPatchId = D.landLib.rangePatchIdOnce(wtPath, headSha);
  // plan 3295: computed once, passed only for the review row (wiki/conclusion never take it — core-noun-ok:
  // the real MARKER_FAMILIES keys — see markerIdentityMatch's contract note) so this table can't
  // accidentally seed-only-carry (core-noun-ok: names the real makeSeedOnlyDelta mechanism)
  // a wiki or conclusion marker (core-noun-ok: the real MARKER_FAMILIES keys again).
  const seedOnlyDelta = makeSeedOnlyDelta(wtPath);
  const rows = Object.values(D.L.MARKER_FAMILIES).map((family) => {
    const src = markerSourceEntry(MAIN, slug, handoffLayout, family, readDoc);
    let marker = null;
    for (const content of src ? src.contents : []) {
      marker = D.L.parseMarkerAny(family, content);
      if (marker) break;
    }
    const forThisFamily = family === D.L.MARKER_FAMILIES.review ? seedOnlyDelta : null;
    // plan 4415: the delta-carry for a family a project registered a classifier for (liveCheck).
    const reg = DELTA_CARRY_CLASSIFIERS.get(familyKeyOf(D, family));
    const carryForThisFamily = reg ? makeDeltaCarry(wtPath, reg.classify, null, reg.opts) : null;
    const from = src?.fallback
      ? ` (read from older owned entry ${src.path})`
      : src?.halted
        ? ` (not read: ${src.halted.reason === 'owner' ? 'another owner declared in' : 'could not read'} ${src.halted.path})`
        : '';
    return `  ${D.L.markerStatusRow(family, marker, headSha, headPatchId, forThisFamily, carryForThisFamily)}${from}`;
  });
  return `marker status for ${slug}:\n${rows.join('\n')}`;
}

// plan 2086: emitSeam + the marker-status-table append, in one place — the halt reason at
// every review/wiki/conclusion repin-refused seam (core-noun-ok: the three real MARKER_FAMILIES
// keys) wants the exact same
// `${reason}\n\n${markerStatusTable(...)}` shape; six hand-inlined copies of that
// concatenation is what the reviewer flagged as a drift risk (a future tweak to how the
// table is appended would need identical hand-edits at all six sites).
export function emitSeamWithMarkerTable(code, reason, MAIN, slug, wtPath, handoffLayout, state) {
  const D = landDeps();
  D.spine.emitSeam(
    code,
    `${reason}\n\n${markerStatusTable(MAIN, slug, wtPath, handoffLayout)}`,
    state,
  );
}

// review 2170 [7]: the ONE rework-halt wrapper for every marker family — release the slot if
// possible, then halt with the family's own seam, the released variant carrying the release note
// (plan 2517: TAIL re-entry, no preserved position). Extracted so a future marker family cannot
// adopt the halt but miss the release half (which would silently bring the plan-1219/2150
// head-hold back for just that family). ALWAYS emits (and process-exits via emitSeam) — call only
// on a proven-rework halt.
//
// plan 4042 (D-M15): moved here from the command file, where it had been left purely because
// nothing forced it out. Its body reaches NOTHING spine-resident — `dequeueForRework` and
// `emitSeamWithMarkerTable` are both core siblings and the note builder is a pure lib call — so
// it never needed a dependency-container hop, and its three call sites can import it directly
// once they follow it out. This is the shape the carve is supposed to produce: a function leaving
// the command file SHRINKS the injection container rather than growing it.
export function emitReworkHaltWithRelease(
  state,
  family,
  seamObj,
  MAIN,
  slug,
  wtPath,
  handoffLayout,
) {
  const D = landDeps();
  const dq = dequeueForRework(state, family);
  emitSeamWithMarkerTable(
    seamObj.code,
    seamObj.reason + (dq.dequeued ? D.L.reworkDequeuedNote() : ''),
    MAIN,
    slug,
    wtPath,
    handoffLayout,
    state,
  );
}

export function recordedReviewMarker(MAIN, slug, wtPath, handoffLayout) {
  const D = landDeps();
  if (D.env.DRY) {
    // test hook (mirrors DW_FAKE_DIFF): a fake verdict projects a marker, with optional provenance.
    return D.dry.reviewVerdict()
      ? { verdict: D.dry.reviewVerdict(), detail: D.dry.reviewProvenance() || '' }
      : null;
  }
  // plan 3295: the seed-only carry (core-noun-ok: names the real makeSeedOnlyDelta mechanism) —
  // REVIEW ONLY (recordedWikiDecision / recordedConclusionVerdict below never pass a
  // seedOnlyDelta predicate; core-noun-ok: names the two real sibling functions and the real
  // predicate parameter). Logged once, exactly when the marker was actually
  // honored via the seed-only fallback (core-noun-ok: same mechanism again) rather than a fresh
  // sha or a rebase-stable patch-id.
  const seedOnlyDelta = makeSeedOnlyDelta(wtPath);
  const family = D.L.MARKER_FAMILIES.review;
  return recordedMarker(
    MAIN,
    slug,
    wtPath,
    handoffLayout,
    family,
    (content, headSha, headPatchId) => {
      const marker = D.L.parseReviewMarkerFull(
        content,
        headSha,
        headPatchId,
        seedOnlyDelta,
        makeReviewDeltaCarry(wtPath),
      );
      if (marker?.deltaCarried)
        console.log('review-carry: carried (no-logic) — marker honoured (plan 4668)');
      if (marker?.seedOnlyCarried) {
        const { count } = seedOnlyDelta.describe(marker.sha, headSha);
        console.log(
          `review-carry: seed-only delta ${marker.sha.slice(0, 7)}..${headSha.slice(0, 7)} ` +
            `(${count} files) — marker honoured (plan 3295)`,
        );
      }
      return marker;
    },
  );
}

// recordedWikiDecision (core-noun-ok: this comment documents that real exported function; plan
// 1074): the worktree handoff session entry may carry a
// `Wiki: WROTE|SKIP @ <sha>` marker written by scripts/record-wiki.mjs (core-noun-ok: the real
// literal marker text and its real writer script). Returns
// 'WROTE'|'SKIP'|null (null ⇒ wikiCheckpointSeam decides — core-noun-ok: names the real seam
// function) — the shared recordedMarker
// reader with the wiki family adapter (core-noun-ok: the real MARKER_FAMILIES.wiki adapter).
export function recordedWikiDecision(MAIN, slug, wtPath, handoffLayout) {
  const D = landDeps();
  if (D.env.DRY) return D.dry.wikiDecision() || null; // test hook (mirrors DW_FAKE_REVIEW_VERDICT)
  return recordedMarker(
    MAIN,
    slug,
    wtPath,
    handoffLayout,
    D.L.MARKER_FAMILIES.wiki,
    (content, headSha, headPatchId) => {
      // plan 4695 C2: this family's record carries across a no-logic delta like the review record
      // (plan 4668), through the subject-checkpoint classifier: the review rule minus that
      // checkpoint's own paths.
      const marker = D.L.parseWikiMarker(content, headSha, headPatchId, makeWikiDeltaCarry(wtPath));
      if (marker?.deltaCarried)
        console.log('wiki-carry: carried (no-logic) - marker honoured (plan 4695)');
      return marker ? marker.decision : null;
    },
  );
}

// recordedFamilyMarker (plan 4219): the family-generic reader behind a project landSeam's
// `markerFamily.lookup` — the staleness-guarded, patch-id-aware marker of `familyKey` (an
// L.MARKER_FAMILIES key) as parseMarkerCurrent returns it, or null. The three readers above and
// below keep their own historical return shapes; a new family reads through this one instead of
// adding a fourth hand-written copy.
// plan 4415: `{ deltaCarry }` (optional) is the family's carry predicate, handed to parseMarkerCurrent.
export function recordedFamilyMarker(
  MAIN,
  slug,
  wtPath,
  handoffLayout,
  familyKey,
  { deltaCarry = null } = {},
) {
  const D = landDeps();
  const family = D.L.MARKER_FAMILIES[familyKey];
  if (!family)
    throw new Error(`recordedFamilyMarker: unknown marker family ${JSON.stringify(familyKey)}`);
  return recordedMarker(
    MAIN,
    slug,
    wtPath,
    handoffLayout,
    family,
    (content, headSha, headPatchId) =>
      D.L.parseMarkerCurrent(family, content, headSha, headPatchId, null, deltaCarry),
  );
}

// recordedConclusionVerdict (plan 2033): the session entry may carry a
// `Conclusion: <UPHELD|REFUTED|UNDERDETERMINED>:<detail> @ <sha>` marker written by
// scripts/record-conclusion.mjs. Returns { verdict, detail } or null — the shared
// recordedMarker reader with the conclusion family adapter.
// Deliberately NO DW_FAKE_* DRY hook: the sole caller (gate 2.672) sits inside the
// !DRY seed-views block (core-noun-ok: names the real seed-shard-scoped gate grouping this sits
// in) — like STATUS_FLIP, this gate is exercised at the lib level
// (conclusionReviewSeam tests), never via DRY-mode integration hooks; a documented
// hook that can never fire would only invite false test confidence (review 2033 [1]).
export function recordedConclusionVerdict(MAIN, slug, wtPath, handoffLayout) {
  const D = landDeps();
  return recordedMarker(
    MAIN,
    slug,
    wtPath,
    handoffLayout,
    D.L.MARKER_FAMILIES.conclusion,
    D.L.parseConclusionMarker,
  );
}

// recordedFindings (plan 1205): the worktree handoff session entry's findings sidecar
// (docs/handoff/sessions/<base>.findings.json, written by record-review --findings), parsed.
// Returns the record or null (no sidecar / unreadable / single-file layout). The sha-pin is
// enforced by findingsGate, not here. DRY hook: DW_FAKE_FINDINGS = the sidecar JSON (mirrors
// DW_FAKE_REVIEW_VERDICT).
export function recordedFindings(MAIN, slug, wtPath, handoffLayout) {
  const D = landDeps();
  if (D.env.DRY) return D.dry.findings() ? D.L.parseFindingsRecord(D.dry.findings()) : null;
  if (handoffLayout !== 'sessions') return null;
  // plan 4021: findings FOLLOW the review marker — the sidecar beside the SAME owned entry the
  // review read resolves to (markerSourceEntry, review family), never a sibling entry's. When an
  // adopting session's newer entry carries no Review marker, that is the older entry holding it.
  const src = markerSourceEntry(MAIN, slug, handoffLayout, D.L.MARKER_FAMILIES.review);
  // review round 2: a halted review source has no marker, so there is no sidecar to follow either
  if (!src || src.halted) return null;
  try {
    // Derive the sidecar via the ONE shared helper so writer (record-review) and reader can't drift.
    const sidecarRel = D.L.findingsSidecarPath(src.path);
    // plan 1286: origin-first with a working-tree fallback (see sessionDocCandidates); prefer
    // the record pinned to the CURRENT worktree HEAD — the one findingsGate will honor — and
    // only fall back to any parseable record (the gate then reports its staleness honestly).
    const headSha = D.spawn.run('git', ['-C', wtPath, 'rev-parse', 'HEAD']).trim();
    // review round 3 (8a3528): the STRICT read. A copy that fails for any reason but absence (it
    // throws into the catch below), will not parse, or names another owner halts the whole read —
    // null, so the gate halts — instead of being skipped so an older readable copy is consumed.
    // plan 2838 (review [13]): a stamped sidecar naming ANOTHER plan is never consumed, so plan A's
    // dispositioned record can never satisfy plan B's FINDINGS_OPEN gate. An unstamped legacy
    // sidecar has no owner to disagree with and still rides.
    const parsed = [];
    for (const c of sessionDocCandidates(MAIN, sidecarRel, { strict: true })) {
      const rec = D.L.parseFindingsRecord(c);
      if (!rec || !D.L.sidecarOwnedBy(rec, slug)) return null;
      parsed.push(rec);
    }
    return parsed.find((r) => r.sha === headSha) || parsed[0] || null;
  } catch {
    return null;
  }
}

// Finding dispositions resolve against the current plans authority. A missing record or an
// authority fault never resurrects a legacy checkout plan. DRY has no real corpus.
export function planExistsAtLand(wtPath, id, { readIo = currentPlanIo } = {}) {
  const D = landDeps();
  if (D.env.DRY) return true;
  if (!String(id || '').trim()) return false;
  const io = readIo(wtPath);
  return D.L.planIdInTree(io.list('docs/superpowers/plans', { recursive: true }).join('\n'), id);
}

// plan 1573: win32-only preflight for the ephemeral land checkout's Windows MAX_PATH (260)
// hazard. Session 1436 (2026-07-07) hit `fatal: … Filename too long` mid-land — the ephemeral
// dir name plus a sufficiently deep committed path (a large generated-data subtree, in that
// incident) overflowed
// MAX_PATH with `core.longpaths` unset — and unblocked it with a one-off repo-local
// `git config core.longpaths true`. land-lib's dir-name truncation (this same plan) removes
// most of the overflow, but a sufficiently deep committed path can still exceed MAX_PATH on a
// `core.longpaths`-unset checkout, so both fixes ship together. Spec verdict (board-pass
// 2026-07-07 evening): SET-SILENTLY when unset, not assert-and-instruct — self-healing matches
// done-worktree's style, the setting is safe on any Git-for-Windows this repo supports, and
// assert-and-instruct only turns a one-line fixable condition into an avoidable operator
// round-trip. Repo-local (`--local`), so it is shared by every worktree of this .git (confirmed
// by the session-1436 mitigation) — set once here, never re-asked.
// Exported for direct unit testing (done-worktree.test.mjs) — this shells out to REAL git
// (`run` is not mockable here), so tests drive it against a real temp repo.
export function ensureLongpathsWin32(MAIN) {
  const D = landDeps();
  if (process.platform !== 'win32' || D.env.DRY) return;
  let unset = false;
  try {
    D.spawn.run('git', ['-C', MAIN, 'config', '--get', 'core.longpaths']);
  } catch {
    unset = true; // `git config --get` exits non-zero only when the key is unset
  }
  // review fix: `current` not-'true' collapses BOTH "unset" and "explicitly false" into the same
  // branch — only genuinely UNSET may be silently set; an operator's deliberate `false` (e.g.
  // working around a tool that mishandles long-path-enabled repos) must never be clobbered.
  if (!unset) return;
  D.spawn.run('git', ['-C', MAIN, 'config', '--local', 'core.longpaths', 'true']);
  process.stdout.write(
    'done-worktree: core.longpaths was unset — set true repo-local (win32 MAX_PATH preflight, plan 1573)\n',
  );
}

// ── preflight (returns a seam or null) ───────────────────────────────
// Exported for direct unit testing (done-worktree.test.mjs) — like ensureLongpathsWin32
// above, this shells out to REAL git via `run()`, so tests drive it against a real repo.
export function preflight(wtPath, branch, state) {
  const D = landDeps();
  // plan 5282: under --dry-run only the pushed-tip check runs — its two reads carry their own DRY
  // fakes (DW_FAKE_BRANCH_TIP / DW_FAKE_REMOTE_BRANCH_TIP), so a dry trace can prove the refusal.
  if (D.env.DRY) return pushedTipSeam(wtPath, branch);
  ensureLongpathsWin32(state.main);
  // plan 3422 D4: an ORPHANED in-progress merge/rebase left in the worktree, caught HERE rather
  // than at the queue head (plan 1917 arrived at the head with an unfinished MERGE_HEAD carrying 32
  // unresolved conflicts). Both shapes stop here — conflicted (unmerged paths) and fully resolved
  // but uncommitted — with the state named and the remedy printed. It HALTS, never auto-aborts:
  // discarding someone's half-finished conflict resolution to save a preflight is not ours to do.
  // plan 5282: the spine itself never starts a rebase any more, so there is no spine-owned rebase
  // to resume here — any leftover mutation is the author's.
  const mut = worktreeMutationKind(wtPath);
  if (mut)
    return {
      code: D.L.SEAM.PREFLIGHT_FAIL,
      reason:
        `orphaned-merge-in-progress: this worktree has an unfinished ${mut} (plan 3422 D4). A land ` +
        `cannot merge over one. Finish it or discard it in the worktree FIRST, then re-invoke:\n` +
        `  finish:  resolve the conflicts, then ` +
        `${mut === 'merge' ? '`git commit`' : '`git rebase --continue`  (or `git am --continue`)'}\n` +
        `  discard: ${mut === 'merge' ? '`git merge --abort`' : '`git rebase --abort`  (or `git am --abort`)'}\n` +
        `This is NOT auto-aborted on purpose — discarding it would throw away real resolution ` +
        `work. 🟥 seed shards resolve with \`git checkout --ours\` + a re-run of the plan's apply ` +
        `script, never a hand-merge (branch-hygiene runbook).`,
    };
  // plan 3974 T0: `--no-optional-locks` — a bare `git status` refreshes (writes) the worktree's
  // private index.
  const dirty = D.spawn.run('git', ['--no-optional-locks', '-C', wtPath, 'status', '--porcelain']);
  // plan 985: tolerate the lone cut-worktree `.owner` marker (see L.filterPreflightDirty) —
  // any OTHER dirty path still fails the clean-check.
  const meaningful = D.L.filterPreflightDirty(dirty);
  if (meaningful.length)
    return {
      code: D.L.SEAM.PREFLIGHT_FAIL,
      reason: `worktree not clean:\n${meaningful.join('\n')}`,
    };
  const pushed = pushedTipSeam(wtPath, branch);
  if (pushed) return pushed;
  // plan 3682: a worktree branch must never carry a committed sweep-checkpoint file (see
  // sweepCheckpointOnWorktreeBranch's header comment). A thrown diff failure is a hard
  // PREFLIGHT_FAIL here, never a silent pass-through.
  let sweepCheckpointHit;
  try {
    // plan 4057 defect 3: the base is resolved to a SHA here, inside this fail-closed try, rather
    // than left to the guard's own re-read of the mutable `origin/master` ref. The pushed-tip
    // check above already fetched `origin master <branch>`, so this reads the freshly-fetched tip.
    // Pinning to a sha also stops a concurrent fetch from moving the base
    // between this guard and the rest of the preflight.
    //
    // Deliberately NOT wrapped in its own catch with an `'origin/master'` fallback (gpt-review r1
    // 6096d3/5c922a/3c1f24): that would hand the guard back the very mutable ref this pins, so a
    // transient rev-parse failure followed by ref churn could compare against a different base
    // than the preflight intended. A failure here belongs to the same PREFLIGHT_FAIL below as a
    // failed diff — the fail-closed direction this guard already takes.
    sweepCheckpointHit = D.spine.sweepCheckpointOnWorktreeBranch(
      wtPath,
      branch,
      originMasterTip(wtPath),
    );
  } catch (err) {
    return {
      code: D.L.SEAM.PREFLIGHT_FAIL,
      reason:
        `sweep-checkpoint worktree-branch diff guard failed (plan 3682, fail-closed): ` +
        `${err.message || err}. Investigate (stale/locked refs, an unreachable origin/master, ` +
        `network), then re-run.`,
    };
  }
  if (sweepCheckpointHit)
    return {
      code: D.L.SEAM.PREFLIGHT_FAIL,
      reason:
        `worktree branch carries a committed weekly-sweep checkpoint file (plan 3682): ` +
        `${sweepCheckpointHit.join(', ')}. The sweep deletes this file on a COMPLETED pass, so ` +
        `a branch still carrying one means the render pass did NOT finish. Either finish it ` +
        `(pull this branch and re-run weekly-price-sweep.py with --resume --checkpoint-push ` +
        `until it completes and deletes the file) or drop it before landing ` +
        `(\`git rm ${sweepCheckpointHit.join(' ')}\` + commit).`,
    };
  return null;
}

// plan 5282: the merge takes origin/<branch> AS IT STANDS, pinned to the tip this land reviews
// (state.preflightTip, the worktree HEAD). So the two must be the same commit before anything else
// runs: local commits not yet pushed would be refused at the queue head (land-lib's
// `branch-tip-moved`) after the whole wait, and a remote someone else moved would be merged against
// a review that never saw it. Read LIVE via ls-remote (never a stale tracking ref), after one
// best-effort fetch of `master <branch>` that also refreshes the base the sweep-checkpoint guard
// below pins. A read that fails refuses — an unverifiable push is never treated as a pushed one.
function pushedTipSeam(wtPath, branch) {
  const D = landDeps();
  const fail = (reason) => ({ code: D.L.SEAM.PREFLIGHT_FAIL, reason });
  // DRY: the check runs only when a scenario injects DW_FAKE_REMOTE_BRANCH_TIP (a dry worktree has
  // no real HEAD to compare); unset means "the branch is pushed".
  if (D.env.DRY && D.dry.remoteBranchTip() === undefined) return null;
  if (!D.env.DRY) {
    try {
      D.spawn.run('git', ['-C', wtPath, 'fetch', '--quiet', 'origin', 'master', branch]);
    } catch {
      /* best-effort: the ls-remote below reads origin live either way */
    }
  }
  let head;
  let remote;
  try {
    head = worktreeHeadSha(wtPath);
  } catch (e) {
    return fail(`cannot read the worktree HEAD of ${branch}: ${e.message || e}`);
  }
  try {
    remote = remoteBranchTip(wtPath, branch);
  } catch (e) {
    return fail(
      `cannot verify origin/${branch} (ls-remote failed: ${e.message || e}) — an unverifiable push ` +
        `is never treated as a pushed one. Re-invoke once origin is reachable.`,
    );
  }
  if (!remote)
    return fail(
      `origin/${branch} does not exist — the land merges the PUSHED branch. Push it first ` +
        `(\`git push -u origin ${branch}\` from the worktree), then re-invoke.`,
    );
  if (remote === head) return null;
  if (!D.env.DRY && isAncestor(wtPath, remote, head)) {
    let aheadShas = '';
    try {
      aheadShas = D.spawn
        .run('git', ['-C', wtPath, 'rev-list', '--abbrev-commit', `${remote}..${head}`])
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .join(' ');
    } catch {
      /* the count is decoration — the refusal stands without it */
    }
    return fail(
      `branch has unpushed commits: ${aheadShas || `${remote.slice(0, 9)}..${head.slice(0, 9)}`} — ` +
        `push them (\`git push origin ${branch}\`), re-record the review if the pushed tip is new, ` +
        `then re-invoke. The land merges origin/${branch} exactly as pushed.`,
    );
  }
  return fail(
    `origin/${branch} (${remote.slice(0, 9)}) is not the worktree HEAD (${head.slice(0, 9)}) and ` +
      `HEAD does not simply extend it — someone pushed the branch after this worktree's last ` +
      `commit, or the branch was force-pushed. NOT landed. Reconcile the worktree with ` +
      `origin/${branch} (\`git log --oneline ${head.slice(0, 9)}...origin/${branch}\` shows both ` +
      `sides), push the result, re-record the review for the new tip, then re-invoke.`,
  );
}
