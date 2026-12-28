import { parseFlags } from './parse-flags.mjs';
import { buildPlanIdIndex } from './plan-id-index.mjs';
import { isCloudSession } from './session-env.mjs';
// scripts/coord/done-worktree-lib.mjs
// Pure logic for the done-worktree single-call spine (plan 333).
// No fs, no child_process, no git AT CALL TIME — every function this module defines directly is
// a total function of its inputs, so it can be node:test-unit-tested. The IO shell
// (done-worktree.mjs) feeds it git output and consumes its decisions.
//
// One IO-module import exists (plan 980): the three transient-index-write classifiers are
// RE-EXPORTED from coord-git.mjs (see near the bottom of this file). They are pure string
// predicates and coord-git executes no IO at import, so the re-export does not break the
// unit-testability contract — it just avoids a duplicated regex that could drift.
//
// plan 3961 T2.5/T2.6/T2.7c moved the project-shaped functions (the wiki/status-flip/price-record
// seams, the price-trust baseline data, the pytest-preflight closure, the deploy wall) out to
// scripts/project/*.mjs; plan 4096 T2 then removed the pass-through re-exports of them and MOVED
// this module under scripts/coord/ (it was core by usage — every land-spine module reads it as
// `L`). Rule 3 now applies to it: it imports only its scripts/coord/** siblings. Every sibling it
// imports performs no IO AT IMPORT TIME, whatever IO its own functions may do once CALLED —
// done-worktree-lib.test.mjs's "performs no IO at import time" test proves it for the whole
// aggregate graph empirically (a fresh process, a cwd that resolves to no git repository at all).

import { join } from 'node:path';
// plan 1000: formatConflictCulprits is a PURE string formatter (no git/fs); land-lib
// runs no IO at import (it only defines git-wrapping functions), so importing it here is
// consistent with the coord-git re-export rationale above and keeps this module's
// total-function contract.
import { formatConflictCulprits, mergeTreeWriteTree } from './land-lib.mjs';
// Reuse build-index's frontmatter parser so the archive note's summary is byte-
// identical to the docs/INDEX.md bullet's (same quote-unwrap, same single-line
// scalar handling) — see planSummary below (plan 427).
import {
  readFrontmatterSummary,
  escapeRegex,
  readFrontmatterScalar,
  stripFrontmatter,
} from './build-index-lib.mjs';
// plan 3960 cluster-4 review fix: capturingGroups is the SAME scanner coord-config.mjs's own
// shardIdPattern validator counts groups with (countCaptureGroups, built on it) — pure, no IO,
// same "safe to import a value/pure-function export" precedent as the DEFAULTS/LEGACY_PATHS
// import beside it. See deriveShardPatterns below for why sharing this implementation (instead
// of this module hand-rolling its own capture-group regex) is the actual fix.
import { DEFAULTS, capturingGroups } from './coord-config.mjs';
// plan 4096 T1/S9: the watched-surface predicate (`mobilePreflightNeeded`) and the mobile
// gate's port-collision classifier (`isPortCollision`) USED to be defined here over an import of
// verify-mobile-watched.mjs. Both moved to scripts/project/land-gate-mobile.mjs, the mobile gate's
// own module and their only consumer, once the four-gate carry-forward roster below stopped
// hand-listing gates and started taking the registry-derived predicate table instead.
import { parseWorktreePorcelain } from './worktree-porcelain.mjs';
// plan 2891 T4: the shared session-entry date shape. build-handoff-lib.mjs imports NOTHING
// (a pure renderer core), so this import keeps this module's fs-/child_process-free contract.
// plan 3961 T3.3b: the lane is an opaque token everywhere except this producer and the two
// spine comparisons that branch on it (the LANDING mark set at the head and
// releaseHeadTenureAfterRequeue's early-return) — those three sites, plus this producer, are the
// ONLY ones rewritten to the constants below. Every OTHER 'seed' string literal in this file and
// in landing-queue*.mjs (recorded in the plan 3961 body) is deliberate and stays untouched: the
// strings themselves are external protocol values written into queue/board rows and logs, so
// the values stay byte-identical — only the source of truth for typing them moves here.
export const EXCLUSIVE_LANE = 'seed';
export const FREE_LANE = 'free';

/**
 * @param {string[]} changedFiles paths from `git diff --name-only origin/master...HEAD`
 * @param {string|null} seedLaneFile repo's configured seed-lane file (null ⇒ no monolith lane)
 * @param {string|null} seedShardDir repo's sharded seed root (plan 1300; null ⇒ no shard layout)
 */
export function detectLane(changedFiles, seedLaneFile, seedShardDir = null, derived = {}) {
  return seedScopeOf(changedFiles, seedLaneFile, seedShardDir, derived) === null
    ? FREE_LANE
    : EXCLUSIVE_LANE;
}

// plan 3960 (coord-core step 2): SHARD_REL_SRC / ORDER_MANIFEST_REL_SRC / DERIVED_SHARD_REL_SRC
// (further below) are all BUILT from ONE config key, `shardIdPattern` (coord-config.mjs's
// DEFAULTS — a pure, already-computed constant, never IO; this module's "no fs, no
// child_process, no git" contract is unaffected). `deriveShardPatterns` is pure and exported
// so a test can prove the derivation independently of the module-scope constants below, and so
// a future caller with a genuinely different `shardIdPattern` (a sibling project) gets the same
// three regex sources this one produces for vetapp's today value.
//
// The derivation, in order:
//   1. shardRelSrc — the pattern itself, unchanged.
//   2. orderManifestRelSrc — the pattern's DIRECTORY portion (everything before the last `/`)
//      with its `[A-Z]{2}` country-code fragment turned into a capture group, followed by the
//      literal `order\.json` filename. For today's default this reproduces
//      'records/([A-Z]{2})/order\\.json' byte-for-byte.
//   3. derivedShardRelSrc — the pattern's OWN capture-group content (the record-id fragment,
//      e.g. `record-\d+`), re-wrapped as `(<content>)(?:\.json$|/)` — the shape a derived-data
//      root needs to match either a flat per-record file or a per-record subtree. For today's
//      default this reproduces '(record-\\d+)(?:\\.json$|/)' byte-for-byte.
// Both derivations assume the vetapp-specific "records/<CC>/<file>" shape (a literal
// `[A-Z]{2}` country-code segment in the directory portion, and exactly one capture group in
// the pattern) — coord-config.mjs's own validation only requires "compiles + exactly one
// capture group" (project-agnostic), so THIS module is where the extra vetapp assumption
// lives, and it throws loudly (at module load) rather than silently deriving nonsense if a
// future `shardIdPattern` breaks either assumption.
//
// plan 4071: `null` means "no sharded records" — coord-config.mjs's own `normalizeShardIdPattern`
// already gives that meaning to a null `shardIdPattern` (the same contract `seedShardDir` has),
// so this function returns `null` right back rather than throwing on the property access a bare
// literal would need. A malformed NON-null pattern still throws loudly, unchanged.
export function deriveShardPatterns(shardIdPattern) {
  if (shardIdPattern == null) return null;
  const lastSlash = shardIdPattern.lastIndexOf('/');
  if (lastSlash === -1) {
    throw new Error(
      `deriveShardPatterns: shardIdPattern ${JSON.stringify(shardIdPattern)} has no "/" — ` +
        'expected a "<dir>/<file>" shape (e.g. "records/[A-Z]{2}/(record-\\\\d+)\\\\.json")',
    );
  }
  const dirPart = shardIdPattern.slice(0, lastSlash);
  if (!dirPart.includes('[A-Z]{2}')) {
    throw new Error(
      `deriveShardPatterns: shardIdPattern's directory portion ${JSON.stringify(dirPart)} does ` +
        'not contain a literal "[A-Z]{2}" country-code fragment — cannot derive ' +
        'ORDER_MANIFEST_REL_SRC (the per-country order-manifest pattern)',
    );
  }
  const orderManifestRelSrc = `${dirPart.replace('[A-Z]{2}', '([A-Z]{2})')}/order\\.json`;
  // plan 3960 cluster-4 review fix: this used to be `shardIdPattern.match(/\(([^()]+)\)/)` — the
  // FIRST parenthesis in the string, full stop, regardless of whether it was a real capturing
  // group. coord-config.mjs's own shardIdPattern validator (normalizeShardIdPattern) deliberately
  // ACCEPTS a pattern whose first group is non-capturing (`(?:…)`) or a lookaround (`(?=…)` /
  // `(?!…)` / `(?<=…)` / `(?<!…)`) as long as exactly ONE group elsewhere is a real capture — so a
  // validator-accepted pattern like `records/(?:[A-Z]{2})/(record-\d+)\.json` used to have its
  // record-id fragment silently mis-derived as the CONTENTS of the non-capturing group instead of
  // the real one. capturingGroups (imported from coord-config.mjs — the SAME scanner the
  // validator counts groups with) finds the first GENUINE capturing group, so this can never
  // again disagree with what the validator already proved the pattern contains: exactly one.
  const groups = capturingGroups(shardIdPattern);
  if (groups.length === 0) {
    throw new Error(
      `deriveShardPatterns: shardIdPattern ${JSON.stringify(shardIdPattern)} has no capture ` +
        'group — cannot derive DERIVED_SHARD_REL_SRC (the record-id fragment)',
    );
  }
  const derivedShardRelSrc = `(${groups[0].content})(?:\\.json$|/)`;
  return { shardRelSrc: shardIdPattern, orderManifestRelSrc, derivedShardRelSrc };
}

// plan 4071: coord-config.mjs's CORE `DEFAULTS.shardIdPattern` is now `null` (a config-less
// repo has no per-record shard filename shape) — vetapp's own value lives as a row in vetapp's
// `coord.config.json` instead, and reaches this module only through a CALLER-supplied override
// (seedScopeOf's `derived.shardIdPattern`, shardFileRx/orderManifestRx/derivedShardRx's own
// override params — see spine.mjs's `cfg.shardIdPattern` threading for the real caller). So
// `SHARD_PATTERNS` here is deliberately derived from the BARE core default, which is null, and
// deriveShardPatterns(null) returns null rather than throwing (see its own comment) — this
// module must not fail to LOAD just because the core carries no default to fall back to.
const SHARD_PATTERNS = deriveShardPatterns(DEFAULTS.shardIdPattern);

// A regex-source fragment that matches nothing (JS has no literal for "never match"; a negative
// lookahead on the empty pattern always fails since the empty pattern always succeeds). This is
// what SHARD_REL_SRC / ORDER_MANIFEST_REL_SRC / DERIVED_SHARD_REL_SRC — and so shardFileRx /
// orderManifestRx / derivedShardRx's own defaults — degrade to when no `shardIdPattern` reaches
// this module at all: "no shard layout" must mean "recognizes no shard files", never a thrown
// TypeError from interpolating `null` into a RegExp source string.
const NEVER_MATCH_REL_SRC = '(?!)';

// THE one encoding of a per-record shard filename, relative to the shard root:
// `records/<CC>/<record-id>.json`, capture group 1 = the record id. Every coord
// matcher derives from this string (seedScopeOf / statusFlipSeam here, the
// done-worktree gate views via shardFileRx) so the layout pattern cannot drift
// between gates (plan-1300 review finding 9 — previously three hand-rolled copies).
export const SHARD_REL_SRC = SHARD_PATTERNS?.shardRelSrc ?? NEVER_MATCH_REL_SRC;
export const ORDER_MANIFEST_REL_SRC = SHARD_PATTERNS?.orderManifestRelSrc ?? NEVER_MATCH_REL_SRC;

/**
 * The anchored per-record shard-path regex under a configured shard root.
 * `shardRelSrc` (plan 3960 cluster-1 review fix) defaults to the module's own SHARD_REL_SRC
 * (derived from coord-config.mjs's DEFAULTS.shardIdPattern) — a caller with a REAL loaded
 * `coord.config.json` (done-worktree.mjs's `cfg.shardIdPattern`, run through deriveShardPatterns)
 * passes its own derivation instead, so a repo that configures a non-default `shardIdPattern`
 * actually changes what this matches, rather than the seam being inert for that key.
 */
export function shardFileRx(seedShardDir, shardRelSrc = SHARD_REL_SRC) {
  const escaped = escapeRegex(`${seedShardDir}/`);
  return new RegExp(`^${escaped}${shardRelSrc}$`);
}

/** The anchored per-country order-manifest regex under the seed shard root (see shardFileRx). */
export function orderManifestRx(seedShardDir, orderManifestRelSrc = ORDER_MANIFEST_REL_SRC) {
  const escaped = escapeRegex(`${seedShardDir}/`);
  return new RegExp(`^${escaped}${orderManifestRelSrc}$`);
}

// Plan 1867: record-sharded DERIVED-DATA roots (render-fingerprints / render-store)
// join the seed scope with the same record-id semantics as seed shards. One
// rel encoding covers both observed layouts under a derived root — a flat per-record
// file (`render-fingerprints/record-4.json`) and a per-record subtree
// (`render-store/record-4/<engine>/<hash>/_meta.json`). Derived from `shardIdPattern`
// (plan 3960) — see deriveShardPatterns above.
export const DERIVED_SHARD_REL_SRC = SHARD_PATTERNS?.derivedShardRelSrc ?? NEVER_MATCH_REL_SRC;

/** The anchored per-record derived-shard regex under a configured derived root (see shardFileRx). */
export function derivedShardRx(derivedDir, derivedShardRelSrc = DERIVED_SHARD_REL_SRC) {
  const escaped = escapeRegex(`${derivedDir}/`);
  return new RegExp(`^${escaped}${derivedShardRelSrc}`);
}

// Plan 1867: past this many record ids the scope collapses to {global:true}. A
// corpus-scale rewrite (the 1788/1825/1852 fingerprint rebaselines were 712–899
// files) intersects essentially every concurrent land anyway, and a ~15 KB scope
// JSON would ride the lock registry + argv for no narrowing payoff. The cap is
// UNCONDITIONAL (applies to seed-only scopes too — xhigh review F2 made the
// docstring honest about that), so it sits far above any legitimate batch shape:
// refresh batches run ~30 records (plan 1015/1055 sizing), the largest observed
// seed land is well under 200, while every corpus rebaseline clears 700.
// plan 3960: sourced from coord-config.mjs's `scopeMaxKeys` default (500, unchanged) — a pure
// constant read, no IO, no change to the cap's semantics or the mutex's byte-identical behavior.
export const SCOPE_MAX_RECORDS = DEFAULTS.scopeMaxKeys;

/**
 * The land's SEED SCOPE (plan 1300; plan 1867 derived-data extension). Pure. Since plan
 * 5398 retired the same-PC seed lock it serializes nothing: only the head merges, and the scope
 * decides the lane (null = free, anything else = the seed lane and its LANDING mark).
 *   null                      → no seed/derived surface touched (free lane, no LANDING mark)
 *   {global:true}             → the monolith, chains.json, anything under a shard root
 *                               that is NOT a per-record shard, a derived
 *                               global-on-touch file, or a record set past the
 *                               cap — contends with every other scoped land
 *   {shards:[ids]}            → per-record shards and/or country manifests
 *                               (`manifest:<CC>`) touched — contends only with a
 *                               land whose scope set INTERSECTS
 * A record id is extracted from `<shardDir>/records/<CC>/<record-id>.json`; the
 * id (not the path) is the scope unit, so a country MOVE (same id, two paths)
 * still collides with any other land touching that record.
 *
 * Plan 1867: record-sharded DERIVED-DATA roots (`derived.shardDirs`, e.g.
 * render-fingerprints + render-store) contribute record ids to the SAME set —
 * disjoint-record lands keep merging freely, same-record derived writes
 * serialize exactly like seed shards. `derived.globalFiles` (the append-only
 * observations *.jsonl, which conflict on any concurrent touch) are global on
 * touch. A combined id set larger than `derived.maxRecords` (default
 * SCOPE_MAX_RECORDS, applied UNCONDITIONALLY — with or without derived config)
 * collapses to {global:true} — a corpus rebaseline (712–899 files in the
 * 1788/1825/1852 passes) intersects everything anyway and must not ride
 * argv/registry as a ~15 KB scope. The cap sits far above every legitimate
 * batch shape (see SCOPE_MAX_RECORDS), so absent `derived` config the observable
 * behavior matches plan 1300 for every historically observed diff.
 * `derived.shardIdPattern` (plan 3960 cluster-1 review fix): an optional override of
 * coord-config.mjs's `shardIdPattern` default (this module stays fs-/git-free, so the caller —
 * done-worktree.mjs / spine.mjs, which already hold the LOADED `coord.config.json` — pass the
 * loaded value). Omitted, this resolves to the module's own SHARD_PATTERNS, which is `null` by
 * default (plan 4071: the core `DEFAULTS.shardIdPattern` carries no project-specific literal any
 * more) — shardFileRx/orderManifestRx/derivedShardRx then fall back to their own "matches
 * nothing" default, so an unconfigured caller degrades to "no shard files recognized" rather
 * than throwing. Provided, `deriveShardPatterns` recomputes the three regex sources fresh from
 * it, so a configured `shardIdPattern` actually changes what shardFileRx / orderManifestRx /
 * derivedShardRx match here, instead of the seam being inert for that key.
 * @param {string[]} changedFiles
 * @param {string|null} seedLaneFile
 * @param {string|null} seedShardDir
 * @param {{shardDirs?: string[], globalFiles?: string[], maxRecords?: number, shardIdPattern?: string}} derived
 */
export function seedScopeOf(changedFiles, seedLaneFile, seedShardDir = null, derived = {}) {
  const {
    shardDirs = [],
    globalFiles = [],
    maxRecords = SCOPE_MAX_RECORDS,
    shardIdPattern,
  } = derived;
  if (!seedLaneFile && !seedShardDir && shardDirs.length === 0 && globalFiles.length === 0)
    return null;
  if (seedLaneFile && changedFiles.includes(seedLaneFile)) return { global: true };
  // plan 4071: `patterns` is `null` whenever neither this call's `shardIdPattern` nor the
  // module's own bare-core-default SHARD_PATTERNS resolved to a real pattern — `?.` below lets
  // shardFileRx/orderManifestRx/derivedShardRx fall back to their own NEVER_MATCH_REL_SRC default
  // param in that case, instead of this function dereferencing a property off `null`.
  const patterns = shardIdPattern ? deriveShardPatterns(shardIdPattern) : SHARD_PATTERNS;
  const globalSet = new Set(globalFiles);
  const roots = [];
  if (seedShardDir)
    roots.push({
      prefix: `${seedShardDir}/`,
      rx: shardFileRx(seedShardDir, patterns?.shardRelSrc),
      manifestRx: orderManifestRx(seedShardDir, patterns?.orderManifestRelSrc),
    });
  for (const d of shardDirs)
    roots.push({
      prefix: `${d}/`,
      rx: derivedShardRx(d, patterns?.derivedShardRelSrc),
      manifestRx: null,
    });
  const ids = new Set();
  let touched = false;
  for (const f of changedFiles) {
    if (globalSet.has(f)) return { global: true };
    for (const { prefix, rx, manifestRx } of roots) {
      if (!f.startsWith(prefix)) continue;
      touched = true;
      const m = f.match(rx);
      if (m) ids.add(m[1]);
      else {
        const manifest = manifestRx && f.match(manifestRx);
        if (!manifest) return { global: true }; // chains / unexpected layout file
        ids.add(`manifest:${manifest[1]}`);
      }
      break;
    }
  }
  if (!touched) return null;
  if (ids.size > maxRecords) return { global: true };
  return { shards: [...ids].sort() };
}

// plan 3961 T2.7c: the land trust gate's merge-base baseline data/filters — TRUST_GATE_ENTRY_FILES,
// TRUST_GATE_MODULE_CLOSURE, TRUST_GATE_EVIDENCE_REGISTRY_FILES, TRUST_GATE_BASE_CODE_DATA_LINKS,
// trustGateClosureTouched, trustGateRegistryTouched, trustGateBaselineRefusals,
// trustGateProofPrefixes, CONSENSUS_FILE_RX, changedConsensusIds — moved to
// scripts/project/land-gate-price-trust.mjs, alongside stageTrustGateBaseCode/runPriceTrustGate
// (plan 3961 T2.4), which are this data's only real consumers. Re-exported below so no existing
// importer of this module breaks (done-worktree.mjs's direct project-module import, and every
// done-worktree.test.mjs import of these names).

/**
 * Build the Windows teardown process-kill PowerShell command (teardown step 1):
 * kill every process whose CommandLine lives under THIS worktree path, return the
 * kill count on stdout.
 *
 * Why a builder + the `$_.ProcessId -ne $PID` clause (plan 681): the previous
 * inline pipeline `Get-CimInstance Win32_Process | Where CommandLine -like '*<wt>*'
 * | Stop-Process -Force | Measure | % Count` exited NON-ZERO (255) on EVERY land —
 * not from CIM CommandLine-access errors (the original hypothesis), but a
 * **self-kill**: the worktree path is embedded as the `-like` search literal in the
 * searcher powershell.exe's OWN command line, so it matches itself and
 * `Stop-Process -Force` terminates the running process mid-pipeline (exit 255, empty
 * stdout). Excluding `$_.ProcessId -ne $PID` removes the only false-positive (the
 * legit node/esbuild dev-server targets keep their distinct PIDs). Belt-and-braces
 * against the original CIM-error hypothesis too: `$ErrorActionPreference =
 * 'SilentlyContinue'` + a forced trailing `exit 0` guarantee a clean run exits 0,
 * and the count comes from stdout, not the pipeline exit code. Dual forward/back-
 * slash match is preserved (plan 378). Pure (no child_process) so it is unit-tested
 * here; the spawn lives in done-worktree.mjs.
 *
 * Plan 3092 — `$PID` alone spares the SEARCHER but not the INVOKER: a session that
 * self-invokes the spine with the worktree path spelled out in the command line
 * (`cd "<wtPath>" && node .../done-worktree.mjs <slug>`) carries that literal path
 * in its OWN `bash.exe` command line, so the sweep matched it and `Stop-Process
 * -Force` killed the invoking shell mid-teardown (observed on the plan-3082 and
 * plan-2303 lands, 2026-08-11): the land had fully succeeded (merge, archive,
 * dequeue) but the harness saw exit 255 and a `prunable` worktree-dir leftover.
 * Passing the spine's `rootPid` walks `Win32_Process.ParentProcessId` upward from
 * it — bounded, cycle-safe — to build the invoking shell's own ancestor set (which
 * includes `rootPid` itself) and excludes that set from the kill match too.
 * Legitimate targets (dev servers spawned under the worktree) are never ancestors
 * of the land process, so they stay killable. The walk runs INSIDE the returned
 * PowerShell string at sweep time — the builder stays pure (no live process-table
 * read here), so this remains a plain string-assertion unit test.
 *
 * The walk also refuses a parent NEWER than its child. Windows never repoints
 * `ParentProcessId` when the true parent exits, so a reused PID can put an unrelated
 * LIVE process in the ancestor set and exempt it from a kill it deserved (/sonnet-review
 * high @ 3d39c5a7, PLAUSIBLE). A real ancestor is always older than its descendant, so
 * a `CreationDate` inversion is positive proof of reuse and stops the climb. The guard
 * is conservative in the safe direction: a missing/unreadable `CreationDate` on either
 * side leaves the climb intact (an over-broad ancestor set only spares a process, while
 * an under-broad one is the self-kill this whole function exists to prevent).
 * @param {string} wtPath worktree path, forward-slash form (`git worktree list` output)
 * @param {number} [rootPid] the spine's own `process.pid`; when omitted the
 *   returned string is byte-identical to the pre-plan-3092 form (no ancestry
 *   clause) — required for the other caller, `pre-push-battery-cap.test.mjs`,
 *   which calls this with one argument.
 * @returns {string} the `-Command` string for `powershell -NoProfile -Command <…>`
 */
export function buildProcessKillCommand(wtPath, rootPid) {
  const wtWin = wtPath.replace(/\//g, '\\');
  const matchPredicate =
    `($_.CommandLine -like '*${wtPath}*' -or $_.CommandLine -like '*${wtWin}*') ` +
    `-and $_.ProcessId -ne $PID`;
  if (rootPid === null || rootPid === undefined) {
    return (
      `$ErrorActionPreference='SilentlyContinue'; $n=0; ` +
      `Get-CimInstance Win32_Process | Where-Object { ${matchPredicate} } | ` +
      `ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; $n++ }; ` +
      `[Console]::Out.Write($n); exit 0`
    );
  }
  const pid = Number(rootPid);
  return (
    `$ErrorActionPreference='SilentlyContinue'; $n=0; ` +
    `$procs=@(Get-CimInstance Win32_Process); $byId=@{}; foreach($p in $procs){ $byId[[int]$p.ProcessId]=$p }; ` +
    `$anc=@{}; $cur=${pid}; $d=0; ` +
    `while($cur -and -not $anc.ContainsKey($cur) -and $d -lt 64){ $anc[$cur]=$true; $cp=$byId[$cur]; if(-not $cp){ break }; ` +
    `$par=[int]$cp.ParentProcessId; if(-not $par){ break }; $pp=$byId[$par]; ` +
    `if($pp -and $cp.CreationDate -and $pp.CreationDate -and $pp.CreationDate -gt $cp.CreationDate){ break }; ` +
    `$cur=$par; $d++ }; ` +
    `$procs | Where-Object { ${matchPredicate} -and -not $anc.ContainsKey([int]$_.ProcessId) } | ` +
    `ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; $n++ }; ` +
    `[Console]::Out.Write($n); exit 0`
  );
}

/** Land argv boundary; retain the historical first-positional slug and numeric wait cap. */
export function parseDoneArgs(argv) {
  // parseFlags optional values are joined-only. Preserve this CLI's older separated numeric
  // form without swallowing a slug after a bare --wait-chunk (plan 2170).
  const normalized = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--wait-chunk') {
      const value = /^\d+$/.test(argv[i + 1] ?? '') ? argv[++i] : WAIT_CHUNK_MAX_SEC;
      normalized.push(`--wait-chunk=${value}`);
    } else {
      normalized.push(token);
      if ((token === '--resume' || token === '--decision') && i + 1 < argv.length)
        normalized.push(argv[++i]);
    }
  }
  const reversionHint =
    'RETIRED (plan 3832). The landed-work-reversion lint no longer halts a land — ' +
    'it prints what the merge removes from master and the land proceeds, so there is ' +
    'nothing to release. Re-run with the slug alone: node scripts/done-worktree.mjs <slug>';
  const { positionals, flags } = parseFlags(normalized, {
    label: 'done-worktree',
    value: ['resume', 'decision', 'wait-chunk'],
    boolean: [
      'dry-run',
      'finish-close-out',
      'test',
      'deploy-despite-red',
      'wait',
      'deploy',
      'carryforward-defer',
    ],
    strict: {
      requireValues: true,
      refuseFlagValues: 'long',
      exclusive: [['wait', 'wait-chunk']],
      positionals: { min: 1 },
      domains: { 'wait-chunk': { pattern: /^\d+$/ } },
      retired: {
        '--prep':
          'RETIRED (plan 5282) — the keep-hot --prep pass was deleted when the land became a merge (no rebase, no gates). Re-run with the slug alone.',
        '--no-rebase':
          'RETIRED (plan 5282) — the --prep --no-rebase review-time proof was deleted when the land became a merge (no rebase, no gates). Re-run with the slug alone.',
        '--fit-check-only':
          'RETIRED (plan 5282) — the cloud land fit check was deleted when the land became a merge (no rebase, no gates). Re-run with the slug alone.',
        '--allow-landed-reversion': reversionHint,
        // The old refusal covered every --allow-landed-reversion-* suffix. The shared
        // retired map takes exact keys, so declare the encountered legacy names as data.
        ...Object.fromEntries(
          argv
            .filter((token) => token.startsWith('--allow-landed-reversion-'))
            .map((token) => [token.split('=')[0], reversionHint]),
        ),
      },
      usage:
        'node scripts/done-worktree.mjs <slug> [--resume <CODE>] [--decision <text>] [--wait | --wait-chunk[=<sec>]] [--deploy] [--test] [--deploy-despite-red] [--carryforward-defer] [--finish-close-out] [--dry-run]',
    },
  });
  return {
    slug: positionals[0] ?? null,
    dryRun: Boolean(flags['dry-run']),
    resume: flags.resume ?? null,
    decision: flags.decision ?? null,
    wait: Boolean(flags.wait),
    waitChunk:
      flags['wait-chunk'] === undefined
        ? 0
        : Math.min(Number(flags['wait-chunk']), WAIT_CHUNK_MAX_SEC),
    deploy: Boolean(flags.deploy),
    deployTest: Boolean(flags.test),
    deployDespiteRed: Boolean(flags['deploy-despite-red']),
    carryforwardDefer: Boolean(flags['carryforward-defer']),
    finishCloseOut: Boolean(flags['finish-close-out']),
  };
}

// ── Seam / exit-code contract ────────────────────────────────────────
// A "seam" is the ONLY point the spine returns control to the agent: a halt
// with HANDOFF:<code> + nonzero exit. Each decider below returns null (proceed)
// or a Seam {code, reason, payload}.

// plan 367 Bug B: a `board.mjs set-state … IN-PROGRESS` on an already-removed row
// fails with "row not found" — on the success/teardown path the row is already
// gone, so this is a benign "already released", NOT a real failure. The release
// path swallows ONLY this (keeps every other set-state error fatal).
export function isRowAbsentError(msg) {
  return /row not found/i.test(String(msg || ''));
}

// plan 1291's `isPortCollision` moved to scripts/project/land-gate-mobile.mjs (plan 4096 T1/S9).

// plan 367 Bug A: the archive step must find the plan WHEREVER it lives, not assume
// `in-progress/`. Given `git ls-files docs/superpowers/plans` output + a basename,
// return the plan's current tracked path — excluding `archive/` (already-archived =
// nothing to move → null, making a partial-crash re-run idempotent). null when absent.
export function resolvePlanRel(lsFiles, base, { archived = false } = {}) {
  const hit = String(lsFiles || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    // plan 822: `{archived}` selects the side — default false = live status folders
    // (excludes archive/, the original behavior); true = ONLY archive/. Mirrors
    // resolvePlanRelById so the closeOut "already archived vs genuinely missing" probe
    // works for legacy date-prefixed slugs too (which have no numeric-ID key).
    .find((l) => l.endsWith(`/${base}`) && l.includes('/archive/') === archived);
  return hit || null;
}

// plan 822: resolve the plan's tracked path by its numeric ID (case-free), returning the
// REAL on-disk path with its original casing. `{archived:false}` (default) matches the live
// status folders (excludes archive/) → null means "not live"; `{archived:true}` matches ONLY
// archive/. WHY by ID: the slug claimed at pickup can lowercase the `NNN-PX-` category tag
// (`811-price-…`) while the tracked file keeps its mixed case (`811-Price-…`). A slug-derived
// basename then mismatches resolvePlanRel's case-sensitive `endsWith` → null → the close-out
// archive `git mv` no-ops and the later `git add archive/<lowercase>.md` throws AFTER the merge
// landed, stranding the land at the archive tail (2026-06-19, plan 811). The 3-digit ID is
// unique and case-free, so keying on it sidesteps the mismatch — exactly what move-plan.mjs
// already does. The `(^|/)` anchor on the ID stops `811` from matching a `1811-…` sibling. Pure.
export function resolvePlanRelById(lsFiles, planId, { archived = false } = {}) {
  const id = String(planId == null ? '' : planId).trim();
  if (!/^\d{3,}$/.test(id)) return null;
  return buildPlanIdIndex(lsFiles, [id]).get(id)?.[archived ? 'archived' : 'live'] ?? null;
}

// plan 3959 T2: buildPlanIdIndex + rowSlugFromIndex moved to scripts/coord/plan-id-index.mjs —
// generic plan-file lookup, no vetapp vocabulary, and claim-plan.mjs (which cannot safely pull in
// this file's own heavy import graph) needed a light-weight import target. Re-exported here so
// the L.buildPlanIdIndex / L.rowSlugFromIndex namespace-import shape done-worktree.mjs already
// uses keeps working unmodified, and so does this module's own re-export of rowSlugFromIndex
// further down (removed once the program's later step retires this shim).
export { buildPlanIdIndex, rowSlugFromIndex } from './plan-id-index.mjs';

// plan 872: derive the 3-digit plan id for a worktree slug that may be MODERN
// (`NNN-PX-desc`, id verbatim) OR BARE/prefix-less (`desc` — the plan-869 mistake the
// claim-time guard now blocks, but plans ALREADY claimed bare must still land). A bare
// slug carries no id, so `planIdOf(slug)` THROWS — and the spine's releaseClaimAfterMerge
// runs POST-merge, where a throw stranded the whole landing (claim ref leaked, plan
// un-archived, board row + worktree orphaned). For a bare slug, recover the id from the
// LIVE plan file whose basename ends with `-<slug>.md` (the file ALWAYS carries the id —
// next-plan-id.mjs prepends `NNN-PX-`); the `-` boundary before the slug prevents a
// substring false-match (`foo` ⊄ `869-UI-barfoo.md`). Excludes archive/. Returns null when
// neither the slug nor any live plan file yields an id — the caller logs + skips (the ref
// leak is healed by reconcile-board), NEVER throws mid-spine. Pure.
export function planIdForSlug(slug, lsFiles) {
  const s = String(slug || '');
  const direct = s.match(/^(\d{3,})-(?![0-9])/);
  if (direct) return direct[1];
  if (!s) return null;
  const esc = escapeRegex(s);
  const re = new RegExp(`(^|/)(\\d{3,})-(?:[^/]+-)?${esc}\\.md$`);
  for (const line of String(lsFiles || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)) {
    if (line.includes('/archive/')) continue;
    const m = line.match(re);
    if (m) return m[2];
  }
  return null;
}

// plan 651: decide HOW closeOut's archive step reaches its goal state (the plan file
// tracked + staged under archive/) from whatever partial state a crashed/interrupted
// prior run left behind, so a bare `done-worktree <slug>` re-run finishes the move
// instead of crashing on it. `src` = resolvePlanRel's result (the plan's tracked
// in-progress/waiting-* path, or null); `srcOnDisk` = does that path exist in the
// worktree right now. Pure so the (small, partial-state-sensitive) branching is
// unit-locked; the IO shell does the existsSync probe + runs the chosen git op.
//   src === null  → 'noop'         resolvePlanRel already found the plan in archive/
//                                  (or absent) — nothing to move (idempotent re-run).
//   srcOnDisk     → 'move'         normal — `git mv -f src arch` (the -f tolerates a
//                                  leftover untracked archive copy from a crashed run).
//   !srcOnDisk    → 'restore-move' half-staged crash (the plan's `Status` step found
//                                  the file already moved on disk but the rename never
//                                  staged: "deletion unstaged + untracked archive copy").
//                                  Restore the tracked content to src, then `git mv -f`
//                                  it over the untracked archive copy — a uniform, idempotent
//                                  path that also recovers a fully-missing working file.
export function archivePlanAction(src, srcOnDisk) {
  if (!src) return 'noop';
  return srcOnDisk ? 'move' : 'restore-move';
}

// plan 651: does the FIRST `**Status:**` line already read ✅ COMPLETED? Used to make
// the close-out's two status-flips idempotent across a partial-run re-run — the handoff
// session-entry flip and the archived plan-body stamp both skip when already complete,
// so a re-run neither churns the file nor re-dates an already-closed plan. Checks ONLY
// the first Status line — the exact line `flipSessionCompleted` / `stampArchivedStatus`
// (via setStatusLine) rewrite — so a LATER quoted/example `**Status:** ✅ COMPLETED`
// line elsewhere in a body can't false-positive the gate and skip stamping the real
// (first) line, which would archive the plan with a stale READY status. Pure.
//
// Scans the frontmatter-STRIPPED body (plan 2392 review finding 0) — setStatusLine's
// own existing-Status match now does the same, so the two agree on which line is
// "the first Status line". Before this, a malformed/hand-edited frontmatter block
// containing a stray column-0 `**Status:**`-shaped line (however unlikely) could
// make this raw-content scan see a false, non-COMPLETED "first" line while the
// real, already-archived body Status line sat later and unread — re-triggering
// stampArchivedStatus on an already-closed plan and overwriting its true archive
// date with today's.
export function statusAlreadyCompleted(txt) {
  const first = stripFrontmatter(String(txt || '')).match(/^\*\*Status:\*\*.*$/m);
  return first ? /✅\s*COMPLETED/.test(first[0]) : false;
}

// plan 3959 T2: the session-entry resolution protocol (isArchiveSessionPath through
// ambiguousSessionEntryMessage) moved to scripts/coord/review-markers.mjs — generic, no
// vetapp vocabulary. Re-exported below (with the rest of that module's names) so no existing
// importer breaks.

// plan 1329: a recurring calendar "heartbeat" plan declares `heartbeat: <days>` in
// frontmatter (e.g. 1078 SEO weekly → `heartbeat: 7`). done-worktree honors it by
// RE-FILING the plan to waiting-date/ +<days> on land instead of archiving it — a
// heartbeat NEVER archives (running it IS the deliverable), so it stays in the
// GENERATED active region and never enters the hand-maintained archive narrative
// (which is exactly what tripped the archive-consistency lint on every re-file before
// this plan). Returns the positive integer day count, or null when the key is absent /
// non-positive / unparseable → the normal archive close-out path. Pure.
// The definition lives in build-index-lib.mjs (plan 8642); re-exported through the shared heartbeat
// resolver (plan 8072) so every existing importer keeps it.
export { readHeartbeatDays } from './heartbeat-release.mjs';

// runDate (`YYYY-MM-DD`) + days → the next trip date (`YYYY-MM-DD`). Computed in UTC so
// it never drifts a day across a DST boundary, and pure (the Date is built from an
// explicit ISO string, never `now`) so it is deterministic + unit-testable. Throws on a
// malformed runDate rather than silently emitting `NaN-NaN-NaN`.
export function nextHeartbeatDate(runDate, days) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(runDate || ''))) {
    throw new Error(`nextHeartbeatDate: runDate must be YYYY-MM-DD, got "${runDate}"`);
  }
  const d = new Date(`${runDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// ── plan 427: close-out narrative fields (state.sessionN + state.summary) ──
// The archive note + close-out commit subject interpolate state.sessionN /
// state.summary, but main()'s state literal never set either — so every archive
// note rendered '(session ?)' with an empty summary and every commit subject fell
// back to 'closed via spine'. closeOut() now feeds these three pure helpers.

// Pull the session number from a `handoff/sessions/YYYY-MM-DD-session-<N>.md`
// path. This is the live source at note-build time: the board row (which also
// carries the number) is already removed earlier in closeOut(). <N> is the global
// session counter plus an optional same-day letter suffix (19b, 97c). Returns null
// for the single-file layout ('handoff.md'), the DRY placeholder, or any path
// without the marker — the caller's `?? '?'` then renders it.
export function sessionNumFromSessionFile(sf) {
  if (!sf) return null;
  const m = String(sf).match(/-session-(\d+[a-z]?)\.md$/i);
  return m ? m[1] : null;
}

// The plan's frontmatter `summary:` one-liner (via build-index's parser, so it
// matches the INDEX bullet exactly), or null when absent. Returning null — not the
// parser's '' — is deliberate: it lets the caller's `?? '?'` / `?? 'closed via
// spine'` fallbacks fire ('' would suppress them, since '' is neither null nor
// undefined).
export function planSummary(content) {
  return readFrontmatterSummary(content) || null;
}

// plan 2604: the child-env scrub itself lives in the LEAF scripts/coord/child-env.mjs (see its header
// for why it must sit at the spawn seam and why it matches case-insensitively). Re-exported here
// so existing `L.`-namespace callers and the test suite keep one import site.
export { CHILD_ENV_STRIP, GIT_ENV_PREFIXES, childEnv, spawnEnv } from './child-env.mjs';

// Single-line, length-clamped form for a git commit subject (git convention caps
// the subject ~72 chars; a frontmatter summary can be multi-sentence). null-safe:
// null/'' pass through unchanged so the caller's `?? 'closed via spine'` fallback
// still fires.
export function clampSubject(s, max = 72) {
  if (!s) return s;
  const one = String(s).replace(/\s+/g, ' ').trim();
  return one.length <= max ? one : `${one.slice(0, max - 1).trimEnd()}…`;
}

// plan 5282: a land is a merge, so it has NO test-shaped seams. Deleted with their emitters, not
// flagged off: REBASE_CONFLICT, REBASE_UGLY, LAND_BLOCKED_HOLDING (the land never rebases, and a
// merge conflict at the head now RELEASES the slot as plain LAND_BLOCKED), BUILD_FAILED,
// MOBILE_FAILED, SEED_SANITY_FAILED, PYTEST_FAILED, PYTEST_STARVED, PYTEST_DIRTIED_TREE,
// BATTERY_FAILED, BATTERY_STARVED, PRICE_GATE_FAILED, PRETTIER_DRIFT, GATE_NON_CONVERGENT,
// every *_CHUNKED seam (PYTEST, BATTERY, BUILD, MOBILE, HEAD_LOCK, SYNC_PUSH, PRICE_TRUST),
// LAND_FIT_LOCAL, DISK_HEADROOM_LOW and DEPLOY_GATE_FAILED. Their exit numbers are retired, never
// reused (see EXIT below). What is left are the non-test halts: preflight, the merge conflict, the
// review / findings / wiki / seed-provenance paperwork, the queue, and the post-merge close-out.
export const SEAM = {
  PREFLIGHT_FAIL: 'PREFLIGHT_FAIL',
  LAND_BLOCKED: 'LAND_BLOCKED',
  REVIEW_NEEDED: 'REVIEW_NEEDED',
  DEPLOY_FAILED: 'DEPLOY_FAILED',
  CARRYFORWARD_AMBIGUOUS: 'CARRYFORWARD_AMBIGUOUS',
  PROMOTE_AMBIGUOUS: 'PROMOTE_AMBIGUOUS',
  // plan 504: FIFO landing queue
  QUEUE_WAIT: 'QUEUE_WAIT',
  QUEUE_AT_HEAD: 'QUEUE_AT_HEAD', // plan 4816
  // plan 665 G3: a land whose coord step threw { coordContention } (historically a sibling's
  // foreign dirt outlasting the retry budget; coordWrite has no dirt refusal since plan 5400). A
  // clean, slot-released halt (mirrors the drain's coordContention stop) instead of a
  // stack trace — transient, so a bare re-invoke re-checks and proceeds (like PREFLIGHT_FAIL).
  COORD_CONTENTION: 'COORD_CONTENTION',
  // plan 822: closeOut cannot resolve the plan file to archive — it is in NO live status
  // folder AND not already in archive/ (a genuinely missing plan, not the slug/filename
  // case mismatch the ID-keyed resolution now handles). Fires before the queue, while the merge is
  // being prepared, or after a delivered merge; archiveUnresolvedReason says which. A human must
  // locate/restore the file, then re-invoke (bare).
  ARCHIVE_UNRESOLVED: 'ARCHIVE_UNRESOLVED',
  // plan 1074: pre-merge knowledge-of-record gates (the read/reasoning-layer twin of
  // the data-layer plan-706 `status` Zod guard).
  // STATUS_FLIP — the seed diff flips a record's operationalStatus across the
  // active/closed line (active<->closed_permanently or active<->moved) WITHOUT the
  // rationale the provenance rule demands (a statusNote / an operationalStatus
  // verifications[] entry; closedAt on a closure). The resurrect direction
  // (closed->active) is the loudest — it is the exact failure plan 1074 exists to
  // stop. Resume with --resume STATUS_FLIP after fixing the row (or a conscious
  // override once the flip is confirmed genuine).
  STATUS_FLIP: 'STATUS_FLIP',
  // WIKI_CHECKPOINT — the land diff touched a subject the wiki OWNS (a platform
  // adapter, the data-pipeline inspectors, a pricing-concept module, or the seed
  // chains[] registry) but no current wiki decision record exists on coord/reviews.
  // Forces the "did this teach the wiki something durable?" decision
  // (scripts/record-wiki.mjs); a SKIP is allowed but logged VISIBLY so the checkpoint
  // keeps its teeth (a silent always-skip would decay it to a toothless advisory).
  WIKI_CHECKPOINT: 'WIKI_CHECKPOINT',
  // plan 1205: findings-as-data land gate. A review recorded as NITS/BUGS-FOUND for the
  // current HEAD must carry an attached findings record (scripts/record-review.mjs
  // --findings), and EVERY reported finding must be dispositioned — filed as a plan
  // (machine-verified), fixed in-diff, or explicitly waved (--wontfix, reason required)
  // — before the land. Unlike the other pre-merge seams there is NO --resume skip — the way
  // through is always to disposition each finding (a bare re-invoke then re-reads the record).
  FINDINGS_OPEN: 'FINDINGS_OPEN',
  // plan 1528 Phase B: the head-holder kept losing the merge push race (six lost non-ff races,
  // twice) or held the head past the progress-aware hold clock while ≥1 waiter sat behind it — so
  // the spine RELEASED the head: the queue entry moved to the tail (dequeue+enqueue in ONE atomic
  // coordWrite commit — landing-queue.mjs requeue), and the plans' claims
  // flipped back from LANDING to ACTIVE. Re-invoke (bare or --resume LAND_BLOCKED_REQUEUED — both
  // re-enter at the queue-wait step, never the merge step). Capped at 2 requeues per land attempt.
  LAND_BLOCKED_REQUEUED: 'LAND_BLOCKED_REQUEUED',
  // plan 2033: pre-merge conclusion-review gate for world-claim seed writes. The seed
  // diff OVERWRITES an established world-claim field (coord.config.json's
  // land.worldClaimFields — a claim about external reality: liveness / record type /
  // chain attribution / booking identity) but no current UPHELD adversarial-review
  // conclusion record exists (scripts/record-conclusion.mjs). --resume
  // CONCLUSION_REVIEW is the explicit operator-waiver valve.
  CONCLUSION_REVIEW: 'CONCLUSION_REVIEW',
  // plan 3078: the land diff RE-INTRODUCES the retired seedLaneFile monolith, which CLAUDE.md
  // forbids explicitly ("a re-appearing monolith is a resurrected legacy write") — the sharded
  // seed under seedShardDir is the only seed surface. Fires pre-merge/pre-queue; --resume
  // plan 3832: LANDED_REVERSION (seam string + exit 32) was here and is RETIRED. The
  // landed-work-reversion lint is ADVISORY now — done-worktree prints its findings and merges.
  // plan 5729: SEED_BASE_UNRESOLVED (plan 3282, exit 38) was here and is RETIRED. The land
  // snapshot (land/land-snapshot.mjs) resolves the merge-base once for EVERY land and refuses an
  // unresolvable one as a typed PREFLIGHT_FAIL, so the seed-only seam had nothing left to guard.
  // plan 5397: the land reached its own deadline (land.localTimeoutSeconds, armed in-process by
  // land/deadline.mjs; the caller types no `timeout` prefix any more). Before the merge it is a
  // stuck seam with a bare re-invoke; after it, state.mergeSha routes it as merged (plan 629).
  LAND_TIMEOUT: 'LAND_TIMEOUT',
};

// Distinct nonzero exit code per seam so a wrapper/agent can branch on $?.
// RETIRED numbers are never reused: a result sidecar written before a retirement can still carry
// the old code, and handing its number to a new seam would make those records read as that seam.
//   12 REBASE_CONFLICT, 13 REBASE_UGLY, 19 LAND_BLOCKED_HOLDING, 20 BUILD_FAILED,
//   21 ARTIFACT_STALE (plan 1024), 23 MOBILE_FAILED, 27 PRICE_GATE_FAILED, 30 PRETTIER_DRIFT,
//   32 LANDED_REVERSION (plan 3832), 33 DEPLOY_GATE_FAILED, 34 PYTEST_FAILED, 35 BATTERY_FAILED,
//   36 OMNIBUS_CARRYFORWARD (plan 3961), 39 PYTEST_CHUNKED, 40 PREP_EXIT.GATE_CHUNKED,
//   41 BATTERY_CHUNKED, 42 GATE_NON_CONVERGENT, 43 PREP_EXIT.GATE_NON_CONVERGENT,
//   44 BUILD_CHUNKED, 45 MOBILE_CHUNKED, 46 HEAD_LOCK_CHUNKED, 47 DISK_HEADROOM_LOW,
//   48 PYTEST_STARVED, 49 BATTERY_STARVED, 50 PYTEST_DIRTIED_TREE, 51 SYNC_PUSH_CHUNKED,
//   52 SEED_SANITY_FAILED, 54 PRICE_TRUST_CHUNKED, 55 LAND_FIT_LOCAL — every one retired by
//   plan 5282 unless noted; 38 SEED_BASE_UNRESOLVED (plan 5729).
export const EXIT = {
  [SEAM.PREFLIGHT_FAIL]: 10,
  [SEAM.REVIEW_NEEDED]: 11,
  [SEAM.DEPLOY_FAILED]: 14,
  [SEAM.CARRYFORWARD_AMBIGUOUS]: 15,
  [SEAM.PROMOTE_AMBIGUOUS]: 16,
  [SEAM.LAND_BLOCKED]: 17,
  [SEAM.QUEUE_WAIT]: 18,
  [SEAM.QUEUE_AT_HEAD]: 53, // plan 4816
  [SEAM.COORD_CONTENTION]: 22,
  [SEAM.ARCHIVE_UNRESOLVED]: 24,
  [SEAM.STATUS_FLIP]: 25, // plan 1074
  [SEAM.WIKI_CHECKPOINT]: 26, // plan 1074
  [SEAM.FINDINGS_OPEN]: 28, // plan 1205
  [SEAM.LAND_BLOCKED_REQUEUED]: 29, // plan 1528
  [SEAM.CONCLUSION_REVIEW]: 31, // plan 2033
  // Exits 37 (plan 5390) and 38 (plan 5729) are retired; never reuse them.
  [SEAM.LAND_TIMEOUT]: 56, // plan 5397
};

// ── plan 629: drain land-seam destination taxonomy ────────────────────
// When the drain lands a worker's pushed branch via the spine and the spine HALTS
// at a seam, the half-landed plan has exactly three honest destinations — NOT the
// one-size-fits-all waiting-operator/ park that made the folder unreadable (the
// 2026-06-15 audit: 621 parked READY-bodied though its code had shipped; 622 a
// land-stuck conflict mislabelled "needs an operator decision"):
//
//   'archive'  — the merge ALREADY landed (branch is an ancestor of origin/master);
//                a POST-merge seam (carry-forward / promote / deploy) fired. The code
//                is on master — finish the close-out (archive + board-remove +
//                teardown), never park with a stale READY body.
//   'resume'   — a LAND-STUCK seam: the land did not complete (a merge conflict,
//                review/preflight paperwork). KEEP the plan in in-progress/ with a
//                RESUME-NEEDED:<CODE> marker; the operator/agent resolves and re-invokes
//                done-worktree. This is "finish the land," NOT "decide whether to do the
//                work" — the work was greenlit at claim (operator taxonomy, plan 629
//                Task 3, 2026-06-15).
//   'operator' — an UNKNOWN seam (spawn failure / no HANDOFF line): genuinely unclear →
//                park to waiting-operator/ for a human to look (the conservative default).
//
// QUEUE_WAIT / QUEUE_AT_HEAD are retryable and never reach this classifier; the post-merge seams are
// caught by `branchMerged` first, so the LAND_STUCK set only ever decides not-merged
// seams. Pure so the (small, error-prone) routing rule is unit-locked.
export const LAND_STUCK_SEAMS = new Set([
  SEAM.LAND_BLOCKED,
  SEAM.REVIEW_NEEDED,
  SEAM.PREFLIGHT_FAIL,
  // plan 665 G3: a coord-contention halt is usually PRE-merge (enqueue / board LANDING) →
  // branch not landed → 'resume'. It CAN also fire post-merge (board remove in closeOut), but
  // there branchMerged is true so landSeamDisposition short-circuits to 'archive' first.
  SEAM.COORD_CONTENTION,
  // plan 1074: both fire PRE-merge (the seam halts before the FIFO queue), so a not-merged halt
  // keeps the plan in in-progress/ with a RESUME-NEEDED:<CODE> marker.
  SEAM.STATUS_FLIP,
  SEAM.WIKI_CHECKPOINT,
  // plan 1205: pre-merge findings gate — the way through is to disposition each open finding
  // (record-review disposition …) then re-invoke (bare — there is no --resume skip for it).
  SEAM.FINDINGS_OPEN,
  // plan 1528: a requeued land is land-stuck by definition — the code hasn't merged; both
  // `--resume LAND_BLOCKED_REQUEUED` and a bare re-invoke re-enter at the queue-wait step.
  SEAM.LAND_BLOCKED_REQUEUED,
  // plan 2033: pre-merge conclusion gate — --resume CONCLUSION_REVIEW is the operator waiver.
  SEAM.CONCLUSION_REVIEW,
  // plan 5397: a pre-merge deadline halt — the land did not complete; a bare re-invoke runs it again.
  SEAM.LAND_TIMEOUT,
]);

export function landSeamDisposition(seam, branchMerged) {
  // plan 822: the one deliberate exception to "branchMerged ALWAYS archives". An unresolved
  // archive (the plan file is missing from every status folder) cannot be healed by re-running
  // the close-out — the re-run re-seams. It needs a human to locate/restore the file, so park
  // for the operator even post-merge instead of looping on the 'archive' disposition.
  if (seam === SEAM.ARCHIVE_UNRESOLVED) return 'operator';
  if (branchMerged) return 'archive';
  if (LAND_STUCK_SEAMS.has(seam)) return 'resume';
  return 'operator';
}

// The `--resume <CODE>` a land-stuck seam re-enters with, or null for a bare re-invoke. plan 5282:
// no seam re-enters at the merge any more (LAND_BLOCKED_HOLDING is gone): a merge conflict needs a
// merge commit on the branch, a re-recorded review and a fresh land, and a lost push race is a
// plain re-invoke. Pure.
export function landResumeCode(seam) {
  if (
    // PREFLIGHT_FAIL and COORD_CONTENTION are transient (foreign-dirt) — a bare re-invoke re-checks
    // and proceeds once the sibling's dirt clears (plan 665). ARCHIVE_UNRESOLVED (plan 822) heals
    // the same way once a human restores the plan file.
    seam === SEAM.PREFLIGHT_FAIL ||
    seam === SEAM.COORD_CONTENTION ||
    seam === SEAM.ARCHIVE_UNRESOLVED ||
    // plan 5282: LAND_BLOCKED is fixed on the branch (merge origin/master, resolve, push) or on the
    // shared main tree, then the land runs again from the top — never a skip of anything.
    seam === SEAM.LAND_BLOCKED ||
    // plan 5397: a deadline halt skips nothing on the way back in — the land simply runs again.
    seam === SEAM.LAND_TIMEOUT ||
    // plan 5742 S16: the review seam has no resume skip. The way through is to review the tip
    // (/gpt-review, or a self-attested verdict for a tier with no runner) and run the land again.
    seam === SEAM.REVIEW_NEEDED ||
    // Findings must be dispositioned, then checked again; this seam has no resume skip.
    seam === SEAM.FINDINGS_OPEN
  )
    return null;
  return seam; // STATUS_FLIP / … resume on their own code
}

// The done-worktree command a land-stuck plan's RESUME-NEEDED marker names, so the
// next reader (operator OR a re-pickup) knows the exact one-liner to finish the land.
export function landResumeCommand(slug, seam) {
  const code = landResumeCode(seam);
  return code
    ? `node scripts/done-worktree.mjs ${slug} --resume ${code}`
    : `node scripts/done-worktree.mjs ${slug}`;
}

// Cloud vs local: a one-line delegate to the one marker contract (plan 5364 S1, session-env.mjs),
// kept under this name for the spine / teardown callers. `env` is injectable so a test never has
// to mutate process.env; the real default lets a done-worktree.mjs call site take no argument.
export function isCloudLand(env = process.env) {
  return isCloudSession(env);
}

// ── plan 3225 Fix B: the stale-halt `--resume` nag (pure decider) ─────────────
//
// `--resume <SEAM>` is the designed valve for "I fixed the ONE thing that halted the last land,
// re-enter past it" — and it was HABIT-ONLY: nothing reminded a session it existed at the moment it
// mattered. Session 3099 (2026-08-16) called done-worktree fresh after a 3-file fix and silently
// re-ran every seam from the top, "out of habit rather than checking first". The terminal
// sidecar already records every exit's seam code + timestamp (writeResultSidecar, plan 665 G4.1), so
// the reminder costs one file read this invocation already knows how to do.
//
// WARN-ONLY, NEVER A BLOCK — deliberately, and this is the whole safety argument: a fresh full run
// is ALWAYS sound (a broad delta, or plain distrust of the earlier fix, are both good reasons to
// re-prove everything), so the worst case of ignoring this line is the cost we pay today. Refusing
// or auto-resuming would trade a cost problem for a correctness one.
//
// The predicate reuses the EXISTING taxonomy rather than a second hand-written seam list (which is
// how one list silently drifts from the other): LAND_STUCK_SEAMS is already "halted before the merge,
// `--resume` is the way through", and `landResumeCode` already knows which of those have a real skip
// code at all. A seam whose resume code is null (PREFLIGHT_FAIL, COORD_CONTENTION, LAND_BLOCKED)
// resumes via a BARE re-invoke — which is exactly what this invocation already is, so nagging about
// it would be pure noise. SUCCESS / CRASH / every post-merge seam fall out for free, never being
// LAND_STUCK members.
export const RESUME_NAG_MAX_AGE_MS = 24 * 60 * 60 * 1000;

// Returns the warning text, or null for silence. Pure: the caller supplies the already-read sidecar
// (null when absent/unparseable) and the clock.
export function staleHaltResumeNag({
  sidecar,
  slug,
  nowMs,
  resume = null,
  maxAgeMs = RESUME_NAG_MAX_AGE_MS,
}) {
  // `--resume` was passed: the session is already doing the thing this nag exists to suggest.
  if (resume) return null;
  if (!sidecar || typeof sidecar !== 'object') return null;
  const code = sidecar.code;
  if (typeof code !== 'string' || !LAND_STUCK_SEAMS.has(code)) return null;
  const resumeCode = landResumeCode(code);
  if (!resumeCode) return null; // resumes via a bare re-invoke — i.e. this one
  // A recent halt only. An unparseable stamp, or one in the FUTURE (clock skew, a VM-snapshot
  // resume), is not evidence of anything — the same direction pass-cache-kernel's `isLive` takes,
  // and silence is the cheap failure for an advisory line.
  const t = Date.parse(sidecar.timestamp ?? '');
  if (Number.isNaN(t) || t > nowMs || nowMs - t > maxAgeMs) return null;
  const mins = Math.round((nowMs - t) / 60000);
  return (
    `done-worktree: this slug's LAST invocation halted at ${code} ${mins} min ago, and this is a ` +
    `FRESH (non --resume) call — so every seam before it is about to be re-checked from the ` +
    `top (plan 5282: these are data checks and a merge test, never a test suite). If you ` +
    `have already fixed + pushed what ${code} halted on, the call you probably want is:\n` +
    `    ${landResumeCommand(slug, code)}\n` +
    `which re-enters the land past that seam instead of re-running it. Ignoring this is always ` +
    `SOUND — a fresh full run proves strictly more — so re-run fresh whenever the delta is broad ` +
    `or you distrust the fix. Advisory only; nothing is skipped or blocked by this message.`
  );
}

// ── plan 665 G4: --wait detached false-failure hardening (pure deciders) ──────

// G4.3: refuse `--wait` when stdout is NOT a TTY (a detached / background / piped run).
// A detached --wait polls in-process and the harness can KILL it AFTER the land completed,
// surfacing exit 255 with EMPTY output — a false-failure that nearly drove a clobbering
// hand-merge on the plan-653 land (plan 662). Default-deny is the safest fix: the land never
// runs detached, so there is no half-land or stranded lock to recover. Returns the refusal
// reason, or null to proceed. Exemptions: --dry-run (never lands), an attached TTY, and the
// explicit DW_ALLOW_DETACHED_WAIT=1 power-user override (whose detached run is still covered by
// the G4.1 sidecar). plan 5362: the DW_FAKE_QUEUE_POS test-hook exemption is gone — that hook is
// honoured only under --dry-run, which is already exempt. Pure.
// plan 5397: the plan-4816 advisory the deleted land-timeout hook used to inject on a LOCAL
// `--wait-chunk` land, now printed by the land itself. Advisory only, never a refusal; a cloud
// drain's chunk wait is the sanctioned shape there, so it stays silent. Pure.
export function localWaitChunkAdvisory({ waitChunk, cloud }) {
  if (cloud || !waitChunk) return null;
  return (
    'done-worktree: plan 4816: use node scripts/landing-queue-watch.mjs <slug> for local waiting; ' +
    'QUEUE_AT_HEAD (53) means run the bare land now.'
  );
}

export function detachedWaitRefusal({ wait, isTTY, dry, env = {} }) {
  if (!wait || dry || isTTY) return null;
  if (env.DW_ALLOW_DETACHED_WAIT === '1') return null; // explicit override (still writes the sidecar)
  return (
    '--wait was requested but stdout is NOT a TTY (a detached / background / piped run). A detached ' +
    '--wait polls in-process and can be KILLED after completing the land yet report exit 255 with empty ' +
    'output — a false-failure that has nearly driven a clobbering hand-merge (plan 662). Run done-worktree ' +
    '--wait in the FOREGROUND, or — the canonical agent path — drop --wait and launch ' +
    `\`${WATCH_RECIPE}\` via Bash run_in_background:true (zero-token detached ` +
    'poll; exits at head → re-invokes the session; the QUEUE_WAIT seam ' +
    'RETAINS your slot). ' +
    // plan 2819: a non-TTY run is very often an UNATTENDED one, so this refusal is read
    // disproportionately by exactly the sessions the watcher cannot help — offering only the
    // watcher sends them to a wake that never arrives. Shares the clause with the two wait seams
    // rather than restating it: 'can use NEITHER' because this path has already refused --wait.
    unattendedChunkClause('<slug>', 'can use NEITHER') +
    ' Deliberate override: DW_ALLOW_DETACHED_WAIT=1.'
  );
}

// ── plan 504: queue gate + hold-through-conflict (pure) ──
//
// plan 5282: the land-time gate triggers (buildPreflightNeeded, batteryPreflightNeeded and its
// HOOKS_DIR_PREFIX) are gone with the land's own test run.

// plan 2875 delta round 2 (cluster D, review fix — findings d08b59/7157d9/89c720): decide
// acquireBatteryLock's `{ token, concArgs }` outcome from a spawnSync-shaped result (`{ stdout,
// status, error }`), pure — extracted from done-worktree.mjs's acquireBatteryLock so the fix below
// is directly unit-testable without mocking spawnSync or waiting out a real multi-minute timeout.
//
// `status === 4` is battery-lock.mjs's own EXIT_TIMEOUT: admitted to the overflow slot (a token IS
// present — hold it) or the wait simply expired (no token) — either way the mutex's documented
// contract is REDUCED parallelism, never a skip.
//
// `r.error?.code === 'ETIMEDOUT'` is the round-2 fix: OUR OWN spawnSync `timeout` option firing is
// NOT a status battery-lock.mjs ever returned — the caller sizes that timeout well above
// battery-lock's own wait ceiling (see BATTERY_LOCK_ACQUIRE_TIMEOUT_MS), so by construction this
// can only fire after waiting past that ceiling, i.e. behind a holder that is STILL alive. That
// makes it exactly as much a load signal as EXIT_TIMEOUT, and it must clamp the same way — never
// fold into the generic "lock ERROR, run unserialized at full width" branch below, which is exactly
// how the round-1 fix regressed (the plan-2734 thundering herd, reintroduced through a backstop
// meant only as a sanity net).
//
// Any OTHER status/error (a lock ERROR — a flag typo, an fs refusal) is NOT a load signal and keeps
// today's full-parallelism fallback, mirroring scripts/hooks/pre-push.sh's own non-4 branch.
export function batteryLockAcquireOutcome(r) {
  const token = ((r && r.stdout) || '').trim();
  const status = !r || r.error || typeof r.status !== 'number' ? null : r.status;
  if (status === 0 && token) return { token, concArgs: [] };
  if (status === 4) return { token: token || null, concArgs: ['--test-concurrency=2'] };
  if (r?.error?.code === 'ETIMEDOUT') return { token: null, concArgs: ['--test-concurrency=2'] };
  return { token: null, concArgs: [] };
}

// plan 1723 E2: a fresh worktree cut by cut-worktree has NO node_modules (gitignored, not
// carried over) until `pnpm install` runs (E1 does this at cut time; this is the belt-and-
// suspenders for the rare case where that install failed or the worktree was hand-created).
// A land whose diff touches an app-source surface — frontend/**, backend/**, shared/**,
// scripts/** — runs node-based gates (next build, vitest, tsc, prettier) that CANNOT execute
// without deps, so a missing node_modules there must fail-fast at preflight rather than surface
// as a cryptic mid-land gate failure (or, worse, let a worker falsely self-report those gates
// green — the 1710/1711 lands, 2026-07-11). Docs/plans/seed-only lands need no node gate and
// so are exempt. Pure.
export function nodeModulesGatesNeeded(changedFiles) {
  return (changedFiles || []).some((f) => /^(frontend|backend|shared|scripts)\//.test(f));
}

// plan 1723 review (F3/F4): split a prettier file list into length-BOUNDED arg chunks (the twin
// of scripts/hooks/pre-push.sh's `xargs -s 6000`). One unbounded `pnpm exec prettier --check <files…>` arg
// spread overflows cmd.exe's ~8191-char command line for a wide land (the plan-628 class), which
// execFileSync would surface as a spurious PRETTIER_DRIFT. On win32 the caller runs prettier with
// shell:true (pnpm is pnpm.cmd), which joins args UNQUOTED — so a path containing whitespace is
// quoted HERE (else cmd.exe mis-splits it, F3); off-win32 shell is false and args pass literally,
// so quoting must NOT be added. `win` is a param (not process.platform) so this stays deterministic
// under test. Returns an array of arg-arrays; an empty input yields []. Pure.
export function prettierArgChunks(files, { win = false, max = 6000 } = {}) {
  const arg = (f) => (win && /\s/.test(f) ? `"${f}"` : f);
  const chunks = [];
  let cur = [];
  let len = 0;
  for (const f of files || []) {
    const a = arg(f);
    if (cur.length && len + a.length + 1 > max) {
      chunks.push(cur);
      cur = [];
      len = 0;
    }
    cur.push(a);
    len += a.length + 1;
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

// parseBatchManifest relocated to batch-paths.mjs (plan 3962 Decision 5).

// ── plan 2551: THE canonical watch recipe — one constant, every seam text ──────────
//
// Both seam texts below (detachedWaitRefusal, queueWaitReason) used to spell this command out
// themselves. They agreed by luck, not by construction, and the whole cold-head incident is what
// a drifting recipe costs: a session copy-pastes what the spine printed, so the printed string IS
// the behavior. Interpolating ONE constant makes drift between them impossible.
//
// FLAGLESS ON PURPOSE. plan 5282: the watcher is a pure poll — it waits for the slug to reach the
// head and wakes the session; it never rebases or runs a gate (a land is a merge, and the merge
// takes the branch as it stands). Regression-pinned in done-worktree-lib.test.mjs (both seam texts).
//
// Do not "fix" this by appending `--heartbeat-every` either (the plan-2085 rule, unchanged): the
// watcher refreshes the queue heartbeat at every position by default, and once at head-exit, so a
// wait longer than the demote threshold does not reach the head demote-stale.
export const WATCH_RECIPE = 'node scripts/landing-queue-watch.mjs <slug>';

// plan 2655: the same template, interpolated with the WAITER's own slug so the printed
// recipe is copy-paste runnable. WATCH_RECIPE itself stays the literal template constant
// (detachedWaitRefusal has no slug in scope and keeps quoting it verbatim) — this is the
// one place that renders it for a session that DOES know its own slug.
export function watchRecipeFor(slug) {
  return WATCH_RECIPE.replace('<slug>', slug);
}

// The QUEUE_WAIT halt text: position + a rough ETA (~8 min per land ahead of
// us, the 2026-06-09 evening-wave cadence), and the canonical continuation
// path. The queue slot is RETAINED across the halt — re-invoking later keeps
// the position (enqueue is idempotent). plan 1280: the canonical wait is the
// zero-token detached watcher `scripts/landing-queue-watch.mjs` (plan 968; a pure
// poll again since plan 5282), launched via Bash run_in_background and paired with a dead-man ScheduleWakeup — not a
// foreground poll loop. The command itself comes from WATCH_RECIPE above; the
// flagless-and-why rationale lives there, in ONE place.
export function queueWaitReason({ position, total, head, slug }) {
  const ahead = Math.max(0, (position ?? 1) - 1);
  return (
    `queued at position ${position}/${total} behind head ${head} — ETA ~${ahead * 8} min. ` +
    `The queue slot is RETAINED (enqueue is idempotent; re-invoking keeps the position). ` +
    canonicalWaitBlock(slug, `then run a bare done-worktree ${slug}`)
  );
}

// plan 2819: the wait instructions shared by the TWO seams that hand a session a fresh queue
// wait — QUEUE_WAIT and LAND_BLOCKED_REQUEUED. Extracted the moment the second seam existed,
// because the copy this replaced had already drifted on the load-bearing clause: it told EVERY
// session to launch a watcher and END THE TURN, including UNATTENDED (cloud) sessions, which get
// no wake-on-event after a turn ends (plan 1902) and must re-chunk in the SAME turn instead. A
// requeued cloud land following that advice waits forever. One renderer, so the next correction
// to either clause cannot reach only one seam.
//
// `reinvoke` is the only per-seam part: what to run once the watcher wakes you (a bare re-invoke
// at QUEUE_WAIT; bare-or---resume after a requeue, which re-enters at the queue-wait step).
function canonicalWaitBlock(slug, reinvoke) {
  const s = slug || '<slug>';
  return (
    `CANONICAL WAIT: launch \`${watchRecipeFor(s)}\` via Bash run_in_background:true ` +
    `and END THE TURN — it polls at zero token cost, refreshes the queue heartbeat at every position so a long ` +
    `wait stays demote-fresh (plan 2085), and exits the moment ${s} reaches head, which ` +
    `re-invokes the session; ${reinvoke}. Pair with a ~1200s ScheduleWakeup ` +
    `dead-man fallback. Alternatives: re-invoke done-worktree manually when nearer the head, or --wait to ` +
    `poll in-process every ~260 s (foreground TTY only). ` +
    unattendedChunkClause(s, 'use `--wait-chunk` instead')
  );
}

// plan 2819: the one statement of "an unattended session cannot be woken, so it re-chunks in the
// same turn" (plan 1902 + plan 2170). THREE surfaces render it — both queue-wait seams and the
// detached-`--wait` refusal — and each had, or was about to get, its own copy. `verb` is the only
// part that differs: the seams offer --wait-chunk as the alternative to the watcher, while the
// refusal has already ruled --wait out too, so there it is "can use NEITHER".
function unattendedChunkClause(slug, verb) {
  return (
    `UNATTENDED sessions (cloud — no wake-on-event, plan 1902) ${verb}. ` +
    // WAIT_CHUNK_REINVOKE is the repo's ONE statement of the re-invoke mechanics (same turn,
    // foreground, 600000ms) — the chunk seams already render it, so this clause quotes it rather
    // than restating the timeout a second time and letting the two drift.
    `${WAIT_CHUNK_REINVOKE}: \`node scripts/done-worktree.mjs ${slug} --wait-chunk\` — each call ` +
    `blocks in-process up to ~${WAIT_CHUNK_MAX_SEC} s at zero model-token cost (plan 2170).`
  );
}

// ── plan 2170 Ship 3: bounded in-process queue wait for unattended runs ─────────
// One --wait-chunk call blocks in queueEnqueueAndGate's poll loop for at most this many
// seconds, then seams QUEUE_WAIT so the (cloud) session re-invokes in the SAME turn — the
// turn stays alive (the plan-1902 no-wake-on-event constraint) while the wait itself costs
// zero model tokens (vs the pre-2170 pattern: the MODEL re-polled every few minutes, each
// poll turn re-reading 75-150k cache tokens — the measured 2026-07-20 burn). Capped under
// the 600s Bash tool ceiling with margin for the enqueue/status coordWrites, so a chunk
// call given the instructed 600000ms timeout can never be killed mid-wait.
export const WAIT_CHUNK_MAX_SEC = 480;

// The re-invoke instruction shared by both chunk seam texts — one source so the
// exhausted and at-head variants can never drift on the mechanics.
const WAIT_CHUNK_REINVOKE =
  `Re-invoke in THIS SAME TURN (unattended sessions must keep the turn alive — plan 1902; ` +
  `give the Bash call a 600000ms timeout, foreground)`;

// Chunk elapsed without reaching head: slot retained, re-chunk in the same turn.
export function queueWaitChunkReason({ position, total, head }, chunkSec) {
  return (
    `queued at position ${position}/${total} behind head ${head} — the --wait-chunk in-process ` +
    `wait (${chunkSec}s) elapsed without reaching head. The queue slot is RETAINED (enqueue is ` +
    `idempotent). ${WAIT_CHUNK_REINVOKE}: \`node scripts/done-worktree.mjs <slug> --wait-chunk\` ` +
    `— each chunk blocks at zero model-token cost (plan 2170).`
  );
}

// A chunk call that reaches head NEVER proceeds into the land — landing inside a chunk
// would re-open the plan-662 class (a detached/timeout-killed call completing the merge
// yet reporting failure). It seams out instead; the bare re-invoke lands with a full,
// fresh tool-call budget.
export function queueWaitAtHeadReason() {
  return (
    `AT HEAD of the landing queue. A --wait-chunk call is WAIT-ONLY and never lands (a ` +
    `timeout-killed call must not die mid-merge — plan 662). ${WAIT_CHUNK_REINVOKE}: ` +
    `\`node scripts/done-worktree.mjs <slug>\` (bare — no --wait-chunk) to run the land now.`
  );
}

// ── the stale-while-queued conflict probe ──
// While a branch waits in the queue it is probed against fresh origin/master with a non-mutating
// `git merge-tree --write-tree` dry-run. Advisory only.

// Parse `git merge-tree --write-tree --name-only <a> <b>` conflict output: line 1 is the
// written tree OID, then one conflicted path per line until a blank line separates the
// informational-message section (git ≥2.38). Pure; unexpected shapes yield [].
export function parseMergeTreeConflicts(stdout) {
  const lines = String(stdout || '').split(/\r?\n/);
  const files = [];
  for (const ln of lines.slice(1)) {
    if (!ln.trim()) break;
    files.push(ln.trim());
  }
  return files;
}

// plan 2274 review fix: the ONE non-mutating merge-tree dry-run + exit-code classification,
// shared by done-worktree.mjs's preconvergeProbe (plan 1805, near-head attended waits) and
// landing-queue-watch.mjs's staleWhileQueuedProbe (plan 2274 Fix 1, the always-on detached
// watcher). The two had already silently diverged before this extraction — one took explicit
// `-C wtPath` + explicit branch-tip args and cached by (masterTip, branchTip); the other used
// implicit cwd + a literal `HEAD` with no caching — so a future exit-code-assumption fix, a
// git-version compatibility issue, or a `merge-tree` flag change would otherwise need applying
// twice, independently, in two separately-tested files. `execGit` is an injected `(args) =>
// stdout` closure (each caller's own git-invoking wrapper has a different shape/signature —
// this takes a pre-bound closure rather than assuming either one). Returns `{conflicted,
// files}` on a definitive result, or `null` when the probe itself is unavailable this tick (a
// git error OTHER than the documented conflict exit, OR an exit 1 whose stdout does not carry
// a written-tree OID — git also exits 1 for an unresolvable merge parent, "not something we
// can merge" / help_unknown_ref, with empty stdout) — callers treat null as "skip this round",
// never as "clean" (fail-open).
//
// plan 6902: an optional `recoverMergeTree` (the land's project callback, the shape
// land-lib.mjs mergeTreeWriteTree takes) makes the probe agree with the land: a conflict the
// callback resolves reads `{ conflicted: false, files: [], recovered: true }`. Both refs are
// pinned to commit shas first and the callback runs in `repo` (default: this process's cwd, the
// worktree the watcher was launched from). Any failure in that step keeps the conflict result.
export function mergeTreeConflictProbe(
  execGit,
  masterRef,
  branchRef,
  { recoverMergeTree = null, repo = process.cwd() } = {},
) {
  try {
    execGit(['merge-tree', '--write-tree', '--name-only', masterRef, branchRef]);
    return { conflicted: false, files: [] };
  } catch (e) {
    if (e.status !== 1) return null;
    // git exits 1 for a real conflict AND for an unresolvable merge parent ("not something
    // we can merge", help_unknown_ref); only the former prints the written tree OID on line 1.
    const first = String(e.stdout || '')
      .split(/\r?\n/, 1)[0]
      .trim();
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(first)) return null;
    const conflict = { conflicted: true, files: parseMergeTreeConflicts(e.stdout) };
    if (typeof recoverMergeTree !== 'function') return conflict;
    try {
      const pin = (ref) => String(execGit(['rev-parse', '--verify', `${ref}^{commit}`])).trim();
      const tree = mergeTreeWriteTree(repo, pin(masterRef), pin(branchRef), {
        run: (_repo, args) => execGit(args),
        recoverMergeTree,
      });
      if (tree) return { conflicted: false, files: [], recovered: true };
    } catch {
      /* the recovery step is best-effort here: the conflict result stands */
    }
    return conflict;
  }
}

// plan 1000: render the conflict-culprit attribution block for a conflict seam.
function culpritBlock(culprits) {
  return culprits && culprits.length
    ? `\nCulprit (who landed the conflicted file on master since this branch's base):\n${formatConflictCulprits(culprits)}`
    : '';
}

// plan 5282 (design § 4.2): the ONE recovery for a merge conflict, at the pre-queue merge test or
// at the head. The land never rebases, so the author resolves with a MERGE COMMIT on the branch
// (one push; the merge commit contributes no files to the push-time tests), then re-runs the land,
// which enters the queue at the tail and checks whether the review is current. The recovery is
// LANE-SPECIFIC (plan-1239 review finding): a 🟥 seed shard goes through the field merge first;
// any shard left is rewritten by its apply script. A render-store file is never settled
// by taking either side's copy (its merge-up tool resolves it); the other DERIVED-data files take
// the branch's copy; everything else is an ordinary file conflict.
function mergeConflictRecovery(slug, lane) {
  const seedLine =
    lane === 'seed'
      ? ` For a seed shard, first run \`node scripts/project/seed-shard-merge.mjs resolve\` in this merge. ` +
        `For each shard it leaves (every conflicted shard if the command is refused), even if only its sidecar conflicted, ` +
        `take both paths (\`git checkout origin/master -- <both paths>\`; \`git checkout --theirs\` for unmerged paths) and ` +
        `RE-RUN the plan's apply script — never hand-merge the JSON; ` +
        `a render-store file is NEVER settled by taking either side's copy (it loses stored page ` +
        `pointers): run \`node scripts/project/render-store-merge-up.mjs\`, which resolves the ` +
        `store's files in the merge in progress and lists what it leaves for a human; ` +
        `a DERIVED-data file (render-fingerprints / observations) takes ` +
        `the branch's copy, and the next pipeline run re-derives it.`
      : '';
  return (
    `Recover in the worktree: run \`node scripts/cut-worktree.mjs --update --dir <worktree>\` to fetch, ` +
    `merge origin/master and refresh the sparse cone. Resolve the conflicted file(s), commit the merge, ` +
    `rerun the same command, then push once (\`git push origin HEAD\`).${seedLine} A merge of origin/master ` +
    `keeps the review record, which is keyed by the reviewable patch-id. Re-run the land: ` +
    `\`node scripts/done-worktree.mjs ${slug}\` — it re-enters the queue at the tail. Re-record the ` +
    `review only if the re-run land says it is out of date. Never rebase.`
  );
}

// plan 5282: the PRE-QUEUE MERGE TEST found the pushed tip does not merge onto origin/master.
// Nothing is held — the land never took a queue slot. `verdict` is land-lib's mergeTestOntoMaster
// result: `files` (the conflicted paths, `git merge-tree --name-only`), `culprits`
// (attributeConflict per path), `detail` (set when the merge test failed for a reason other than a
// content conflict), `masterTip`.
export function mergeTestConflictReason(branch, slug, verdict = {}, lane = null) {
  const files = verdict.files || [];
  const tip = verdict.masterTip ? ` ${String(verdict.masterTip).slice(0, 9)}` : '';
  if (!files.length) {
    return (
      `merge test: ${branch} could not be merged onto origin/master${tip}, and git named no ` +
      `conflicting file (${verdict.detail || 'no detail'}). NOT queued, nothing held. Inspect the ` +
      `detail (an unreachable origin, an unresolvable tip, a corrupt object), fix it, then re-run ` +
      `\`node scripts/done-worktree.mjs ${slug}\`.`
    );
  }
  return (
    `merge test: ${branch} CONFLICTS with origin/master${tip} — found BEFORE taking a queue slot, ` +
    `so nothing is held. ` +
    mergeConflictRecovery(slug, lane) +
    `\nConflicted files:\n${files.map((f) => `  - ${f}`).join('\n')}${culpritBlock(verdict.culprits)}`
  );
}

// plan 1239 / plan 5282: the at-head merge conflict. master moved after the pre-queue merge test
// and the real merge (land-lib's lander — merge-tree, falling back to a throwaway checkout) now
// conflicts. LAND_BLOCKED, and the queue slot is RELEASED (design § 4.2: the land leaves the queue
// and re-enters at the tail once the author resolves) — before plan 5282 this HELD the slot as
// LAND_BLOCKED_HOLDING. NAME the recovery so the session resolves the CONTENT instead of chasing
// the queue/spine layer (the plan-1174 misdiagnosis). A failure with NO unmerged paths must not
// claim a content conflict: it may be stray ephemeral-checkout state OR a genuine infra fault
// (disk full, a locked .git object), so it says so. `detail` is the (truncated) raw git conflict
// output; `culprits` is land-lib.attributeConflict's per-path plan attribution.
export function ephemeralMergeConflictReason(
  branch,
  slug,
  lane,
  detail = '',
  culprits = [],
  conflictedPaths = [],
) {
  const d = detail ? ` (${detail})` : '';
  if (!conflictedPaths.length) {
    return (
      `the merge of ${branch} onto origin/master FAILED with no content conflict (no unmerged ` +
      `paths)${d} — the queue slot is RELEASED. This is NOT a queue/spine bug and NOT a seed ` +
      `conflict: the cause is EITHER stray state in the throwaway land checkout OR a genuine ` +
      `infrastructure fault (a full disk, a locked .git object, a git error) — INSPECT the detail ` +
      `to tell which, fix it, then re-run \`node scripts/done-worktree.mjs ${slug}\`.`
    );
  }
  return (
    `the merge of ${branch} onto origin/master CONFLICTED at the queue head${d} — master moved ` +
    `after the pre-queue merge test. NOT merged; the queue slot is RELEASED. ` +
    mergeConflictRecovery(slug, lane) +
    `\nConflicted files:\n${conflictedPaths.map((f) => `  - ${f}`).join('\n')}${culpritBlock(culprits)}`
  );
}

// plan 3972: land-lib refused the merge because origin/<branch> no longer carries the tip this
// land reviewed (typed `branch-tip-moved`, see assertExpectedBranchTip). Slot-RELEASING on
// purpose: the new tip needs the review/marker preflight again.
export function branchTipMovedReason(branch, slug, expectedHead, actualHead) {
  return (
    `LAND_BLOCKED (plan 3972): origin/${branch} is at ${actualHead || '(absent)'} but this land ` +
    `reviewed and queued ${expectedHead} — the branch was pushed by someone else AFTER the ` +
    `review (another session, a hand force-push). NOT merged; the queue slot is released. ` +
    `Recover: check what moved (\`git log --oneline ${expectedHead}..origin/${branch}\` from the ` +
    `worktree), reconcile the worktree's HEAD with origin/${branch}, re-review if the content ` +
    `changed, then re-run the land from the top (a bare re-invoke, never --resume): ` +
    `\`node scripts/done-worktree.mjs ${slug}\`.`
  );
}

// plan 2411: landBranchViaEphemeral's push loop already retries a non-ff race 6 times (re-fetch +
// re-merge + re-push each time). EXHAUSTION (all 6 lost the race) means a sibling push kept
// winning between our fetch and our push — not a content conflict. plan 5282: LAND_BLOCKED with
// the queue slot KEPT, so a bare re-invoke re-enters at the head and merges onto the new master
// tip (no LAND_BLOCKED_HOLDING / --resume any more). `detail` is the last attempt's raw git message
// (land-lib's `err.pushDetail`, truncated): the retry classifier is broad, so a permanent rejection
// (branch protection, a stale ref) can match it too — the CAUTION says how to tell.
export function ephemeralPushExhaustedReason(branch, slug, detail = '') {
  const d = detail ? ` (${detail})` : '';
  return (
    `the merge push of ${branch} onto origin/master lost the non-ff race on ALL 6 retry ` +
    `attempts${d} (a sibling push — coordWrite, wiki-commit, another land — kept winning between ` +
    `our fetch and our push). This is NOT a content conflict and NOT a queue/spine bug — most often ` +
    `a persistent push storm. The queue slot is KEPT: re-invoke \`node scripts/done-worktree.mjs ` +
    `${slug}\` (bare) to merge again onto the current master tip. CAUTION: if the SAME rejection ` +
    `detail recurs after a re-invoke, it is NOT a transient race (e.g. a branch-protection rule or a ` +
    `stale ref) — stop and investigate the detail instead. A head silent > 45 min is ` +
    `steal-eligible for waiters.`
  );
}

// ── plan 1528 Phase B: requeue-to-tail when head recovery becomes heavy rework ──────
// The 2026-07-06 plan-1450 incident: ~24 min at head grinding through two rebase
// conflicts, marker re-pins and size-budget shaving while a waiter sat blocked the whole
// time. Every step was a sanctioned recovery — the problem was the AGGREGATE serialized
// under the head mutex. When the recovery crosses from "quick in-slot fix" to heavy
// rework AND someone is actually waiting, the head releases its slot to the tail and
// finishes the rework during the wait.

export const REQUEUE_MAX = 2; // starvation cap: past this the head halts LAND_BLOCKED keeping its slot (livelock guard)
export const REQUEUE_HOLD_MIN = 8; // head-hold minutes WITHOUT progress that count as heavy rework

// plan 4338 T4 (session decision S3): the head-hold clock the requeue trip's arm (c) reads. It
// used to be "minutes since this residency acquired the head", which nothing progress-related ever
// reset — so a cloud land catching up with master in 480 s chunks (20–40 min) tripped the 8-min
// arm at its first conflict event while it was still proving gates. It is now minutes since the
// LATER of head acquisition and the entry's last land-progress stamp (progressIso). A head that
// keeps proving gates keeps resetting it; a head that stopped moving trips it exactly as before.
// Unparseable / absent stamps drop out of the max(); with neither, the clock reads 0 (the arm
// cannot trip — the pre-4338 behaviour for a sidecar with no headAcquiredIso). Clamped at 0.
export function headHoldMinutes({ headAcquiredIso = null, progressIso = null, nowMs }) {
  const stamps = [headAcquiredIso, progressIso]
    .map((iso) => (iso ? Date.parse(iso) : NaN))
    .filter((ms) => Number.isFinite(ms));
  if (!stamps.length) return 0;
  return Math.max(0, (nowMs - Math.max(...stamps)) / 60000);
}

// ── plan 2453: land-attempt events are KEYED by kind, not a boolean flag per type ────
// The per-attempt event tallies used to be N sibling scalars on the sidecar
// (`conflictCount`, then plan 2432's `pushStormCount`) threaded through as mutually-
// exclusive booleans with hand-computed exclusion at the call site, a duplicated
// if/else-if increment block, and per-field zeroing at THREE separate reset sites. A
// third event type needed a third boolean, a third exclusion, a third increment branch
// and a third field zeroed at every reset site — and a MISSED reset does not fail loudly:
// it leaks a stale tally from a PRIOR queue residency into the next attempt's trip
// evaluation, spuriously demoting a clean land. That is exactly the failure class plan
// 2432 removed for the first pair; the boolean shape reintroduced it for every future one.
//
// THIS registry is the single place a new event kind is declared. One entry supplies all
// four things the old shape spread across the file:
//   reasons          the discriminated seam reason(s) that PRODUCE this kind — the caller
//                    already holds `e.reason`, so routing is a lookup, never a boolean
//   feedsConflictArm does it count toward requeueTrip's content-conflict arm (a)?
//   legacyField      the pre-2453 sidecar scalar this kind migrates FROM (omit for a kind
//                    that never had one — a new kind has no legacy on-disk history)
//   noteLabel/Why    how a non-arm kind names itself in the not-taken `why` string
// Reset is structural, not enumerated: freshTallies() derives its zeroed object from these
// keys, so a new kind is zeroed at every reset site with no per-site edit.
export const LAND_EVENT_KINDS = {
  conflict: {
    // rebase-seam and ephemeral-merge CONTENT conflicts share ONE tally: both mean the
    // branch's content collides with master, and plan 1528's arm (a) has always counted
    // them together ("a SECOND conflict in this land attempt").
    reasons: ['rebase-conflict', 'ephemeral-merge-conflict'],
    feedsConflictArm: true,
    legacyField: 'conflictCount',
  },
  pushStorm: {
    // plan 2432: tracked but DELIBERATELY feeds no arm. A push-retry exhaustion means a
    // sibling kept winning the ff-only push race — the branch conflicts with nothing, and
    // the plan-2411 seam says so in as many words ("this is NOT a content conflict … most
    // storms clear within one more round"). Counting it toward arm (a) demoted a land to
    // the tail for a transient race, and made ONE real conflict + ONE storm
    // indistinguishable from two real conflicts. A PERSISTENT storm is still bounded — by
    // arm (c): the head time it burns with waiters behind, which is the honest cost to the
    // queue. It is reported in the not-taken `why` so a storm is visible in the halt log.
    reasons: ['ephemeral-push-nonff-exhausted'],
    feedsConflictArm: false,
    legacyField: 'pushStormCount',
    noteLabel: 'push-storm exhaustion(s)',
    noteWhy: 'deliberately not counted as content conflicts (plan 2432)',
  },
};

// Derived LIVE from the registry on every call, never snapshotted at import time — that is
// what makes "one place declares a kind" literally true (and what lets a test register a
// third kind and observe it reach every reset site with no per-site edit).
export function landEventKeys() {
  return Object.keys(LAND_EVENT_KINDS);
}

// A fresh, fully-zeroed tally object — THE reset primitive. Every reset site calls this
// instead of enumerating fields, so "a new event type cannot be forgotten at any of them"
// is true by construction rather than by discipline.
export function freshTallies() {
  return Object.fromEntries(landEventKeys().map((k) => [k, 0]));
}

// Map a discriminated seam reason to its event kind; null for an unregistered reason (the
// caller decides — done-worktree logs and declines to count rather than inventing a tally
// no arm reads and no reset zeroes).
export function eventKindForReason(reason) {
  if (!reason) return null;
  for (const [kind, def] of Object.entries(LAND_EVENT_KINDS)) {
    if (def.reasons.includes(reason)) return kind;
  }
  return null;
}

// plan 2453 step 4 — SIDECAR BACK-COMPAT DECISION: a land attempt can be mid-flight across
// the deploy of this change (the sidecar survives the very rebase it describes), so the
// read TOLERATES the pre-2453 scalar format and carries the counts over; a silent reset
// would hand a two-conflict attempt a clean slate and lose exactly the demote plan 1528
// exists to make. The keyed `tallies` object WINS when present (it is the newer format);
// a legacy scalar is consulted only for a kind that declares `legacyField` and has no
// keyed value. The WRITE side is new-format only — done-worktree's readLandAttempt
// normalizes at the boundary and DROPS the legacy scalars, so the two encodings can never
// coexist on disk and silently diverge (a reset zeroing `tallies` but not `conflictCount`
// would reintroduce the very stale-leak hazard this plan removes).
export function normalizeTallies(src = {}) {
  const keyed = (src && src.tallies) || {};
  const out = {};
  for (const [kind, def] of Object.entries(LAND_EVENT_KINDS)) {
    const fromKeyed = Number(keyed[kind]);
    const fromLegacy = def.legacyField ? Number(src[def.legacyField]) : NaN;
    out[kind] = Number.isFinite(fromKeyed)
      ? fromKeyed
      : Number.isFinite(fromLegacy)
        ? fromLegacy
        : 0;
  }
  return out;
}

// Total across every kind that feeds the content-conflict arm — the one number arm (a)
// and done-worktree's plan-1867 "resolution artifact" rework hold both key on.
export function conflictTallyTotal(tallies = {}) {
  return landEventKeys()
    .filter((k) => LAND_EVENT_KINDS[k].feedsConflictArm)
    .reduce((n, k) => n + (Number(tallies[k]) || 0), 0);
}

// Pure trip decision — the CONFLICT arms pinned at plan-1528 spec-pass, each gated on ≥1
// waiter behind the head (an empty queue makes holding free) and the ≤2-requeues
// starvation cap. The former arm (b) — source-edit REWORK proven by a marker re-pin
// refused on non-identical patch-ids — was REMOVED by plan 2170: every rework halt now
// routes through done-worktree's dequeueForRework (position-preserving slot release, its
// own L.REQUEUE_MAX-capped counter), so this trip serves conflict-driven requeues only.
//   tallies        the keyed per-attempt event tallies (plan 2453). The pre-2453 scalar
//                  params (`conflictCount` / `pushStormCount`) are still accepted at the
//                  top level and normalized through the SAME migration helper the sidecar
//                  read uses — no second decoding of the old shape.
//   headHoldMin    cumulative minutes since this attempt acquired the head slot (arm c: >8)
//   waitersBehind  queue entries behind the head RIGHT NOW
//   requeueCount   requeues already taken in this land attempt
// Which kinds feed arm (a) is declared ONCE, in LAND_EVENT_KINDS above — this function
// asks the registry rather than naming any kind itself.
// Returns { requeue: true, arms: [...] } or { requeue: false, why }.
export function requeueTrip({
  headHoldMin = 0,
  waitersBehind = 0,
  requeueCount = 0,
  maxRequeues = REQUEUE_MAX,
  holdMinCap = REQUEUE_HOLD_MIN,
  ...eventSource
}) {
  const tallies = normalizeTallies(eventSource);
  if (waitersBehind < 1)
    return { requeue: false, why: 'no waiters behind the head — holding is free' };
  if (requeueCount >= maxRequeues)
    return {
      requeue: false,
      why: `requeue cap reached (${requeueCount}/${maxRequeues}) — holding regardless (starvation guard)`,
    };
  const arms = [];
  const conflicts = conflictTallyTotal(tallies);
  if (conflicts >= 2) arms.push(`second conflict in this land attempt (#${conflicts})`);
  if (headHoldMin > holdMinCap)
    arms.push(`head held ${Math.round(headHoldMin)} min (> ${holdMinCap} min cap)`);
  if (arms.length) return { requeue: true, arms };
  // plan 2432/2453: name every non-arm event the conflict arm deliberately did NOT count,
  // so such a hold is legible in the halt log instead of looking like a no-op evaluation.
  // Generic over the registry — a third non-arm kind gets its note with no edit here.
  const notes = landEventKeys()
    .filter((k) => !LAND_EVENT_KINDS[k].feedsConflictArm && tallies[k])
    .map((k) => {
      const def = LAND_EVENT_KINDS[k];
      return ` — ${tallies[k]} ${def.noteLabel || `${k} event(s)`} noted, ${
        def.noteWhy || 'deliberately not counted as content conflicts'
      }`;
    });
  return {
    requeue: false,
    why: `below threshold (the head keeps its slot for a bare re-invoke)${notes.join('')}`,
  };
}

// The LAND_BLOCKED_REQUEUED halt text. States what tripped, what was RELEASED (the
// opposite of holdingReason's held-slot phrase — mutex freed, board row back to ACTIVE,
// queue entry at the tail), and the way back: finish the rework during the wait, then
// re-invoke (bare or --resume LAND_BLOCKED_REQUEUED — both re-enter at the queue-wait
// step). `queue` is the post-requeue { position, total } when known.
// plan 2170: the `needsReview` fourth param is gone with requeueTrip's rework arm — every
// caller is now a conflict trip (rework halts route through dequeueForRework instead).
//
// plan 2819: this text used to assert "keep-hot --prep keeps the branch rebased + gates
// validated" as a statement of fact about the wait ahead. On this path that was FALSE, and it
// was the sentence that made the cold-arrival loop self-sustaining: the session's OWN watcher
// had already exited at head (watchVerdict treats position 1 as terminal), no spine watcher was
// ever armed here, so a session told "keep-hot has you covered" launched nothing, sat at the
// tail while master moved, and arrived cold — blowing the 8-min head cap into a second requeue.
// The spine now arms a PREP watcher at this seam, so half that sentence became true; the other
// half (the WAKE) can only ever be the session's own watcher, so this seam renders the SHARED
// canonicalWaitBlock — the same one queueWaitReason renders, cloud clause and all. Sharing it is
// not tidiness: the hand-copy that preceded it silently dropped the UNATTENDED branch, which
// would have told a requeued cloud land to end its turn on a wake it can never receive.
export function requeuedReason(arms, lane, queue = null, slug = null) {
  const released =
    lane === 'seed'
      ? 'the plan claims were put back to ACTIVE and the queue entry moved to the TAIL'
      : 'the queue entry moved to the TAIL';
  // position 0 is positionOf's "absent" sentinel — deliberately omitted, not a falsy slip.
  const pos = queue && queue.position > 0 ? ` (now position ${queue.position}/${queue.total})` : '';
  return (
    // At QUEUE_WAIT a session may still have a watcher running; here it provably does not, because
    // a watcher exits at head and head is where the requeue happened. Say so, or "launch your own"
    // reads as optional belt-and-braces.
    `Your previous watcher already EXITED when this land reached head, so nothing is armed. ` +
    `The head kept losing the merge (${arms.join('; ')}) with waiter(s) queued behind, so the ` +
    `head slot was requeued (plan 1528): ${released}${pos}. Then: ` +
    canonicalWaitBlock(
      slug,
      `then re-invoke done-worktree (bare or --resume LAND_BLOCKED_REQUEUED — both re-enter at ` +
        `the queue-wait step, never the merge step)`,
    ) +
    ` Max ${REQUEUE_MAX} requeues per land attempt; past the cap the land halts LAND_BLOCKED, ` +
    `keeping its slot — re-invoke it bare.`
  );
}

// plan 2517 (supersedes plan 2170 Ship 2's preserved-position wording): appended to a
// marker-family halt reason when dequeueForRework released the queue slot — states what
// happened to the slot, so the session never "helpfully" re-enqueues by hand. No position
// is preserved any more (operator ruling, plan 2517: "a plan carries no priority... it
// shouldn't hog the head if it's not ready" — re-entry is a plain tail enqueue, the same as
// any other rejoin).
export function reworkDequeuedNote() {
  return (
    ` The queue slot was RELEASED for this rework (plan 2517) — rework happens OUT of the lane, ` +
    `never on the head slot. Do NOT re-enqueue by hand: when you re-invoke done-worktree after ` +
    `re-recording, the land re-enters the queue at the TAIL (a plan carries no priority — ` +
    `operator ruling, plan 2517), not its original position.`
  );
}

// plan 5742 S8: the reviewable-source regexes (SOURCE_RE, SCRIPTS_SHELL_RE, REVIEW_EXCLUDE_RE)
// and the per-path predicate moved to scripts/coord/reviewable-paths.mjs, so the land's
// review-needed decision and the review record's key read ONE definition.
import { isReviewableDiff as isReviewablePathList } from './reviewable-paths.mjs';

// plan 3961 T2.5: exported (was module-private) so scripts/project/land-seams.mjs can build the
// SAME `{code,reason,payload}` shape for the two seams that moved there (statusFlipSeam,
// wikiCheckpointSeam) — every other seam function in this file keeps using this one copy.
export function seam(code, reason, payload = {}) {
  return { code, reason, payload };
}

import {
  classifyAndBlocks,
  findingWithCanonicalKey,
  isMustFixFinding,
  pointsAtDebtList,
} from './review-markers.mjs';

// ── plan 3972: the coordination-only master delta ──────────────────────────────────────
// Operator ruling 2026-09-12 (paraphrased in the plan body): a branch that merges cleanly must not
// be held up by re-syncing to commits that change no code. The plan-3941 land spent ~50 minutes
// rebasing + re-pinning + gated-force-pushing against master advances that were ENTIRELY the
// queue's own bookkeeping and other sessions' review records — 22 such commits still cost the
// final, clean invocation nine minutes.
//
// `masterDeltaIsCoordinationOnly` is the ONE pure predicate over an already-computed path list
// (`git diff --name-only <merge-base>..origin/master`, spawned by done-worktree.mjs's trySkipSync —
// this module is fs-/git-free by contract, see the header). True iff EVERY path is under one of
// the coordination roots in `prefixes`. Empty delta ⇒ true (nothing moved). PATHS ARE THE
// CRITERION, never commit subjects: a `docs(plans):` subject can carry a code file, so the IO
// shell logs the subjects for telemetry only and decides on this list alone. Backslashes are
// normalised so a Windows-flavoured path list cannot fail the match by spelling.
//
// plan 3961 T2.7b: the prefix list is CONFIG, not a literal this predicate owns — it moved to
// `coord.config.json`'s `land.coordinationOnlyPathPrefixes` (normalizeLand validates shape: an
// array of non-empty, non-duplicate strings) and is threaded in by the one production caller
// (done-worktree.mjs's trySkipSync). `prefixes` is REQUIRED here — a caller with no list in hand
// is a bug, not a repo with no coordination paths (there
// is no meaningful "no config" fallback: an empty coordination-path list makes the predicate
// return false for any non-empty delta, which is a valid config choice, not the null case). A
// trailing `/` on an entry marks a directory prefix, a bare path matches exactly.
// the project's pipeline doc (the real plan-3941 conflict) and every other `docs/` page are NOT
// coordination by the vetapp list — a doc that carries a spec is content, and `wiki/<page>.md` is
// content too; only the append-only `wiki/log.md` line ledger rides along THERE. Widen a project's
// list in its own coord.config.json, never here.
export function masterDeltaIsCoordinationOnly(paths, prefixes) {
  if (!Array.isArray(prefixes)) {
    throw new Error('masterDeltaIsCoordinationOnly: prefixes must be an array of path prefixes');
  }
  if (!Array.isArray(paths)) return false;
  return paths.every((raw) => {
    const p = String(raw ?? '')
      .trim()
      .replace(/\\/g, '/')
      .replace(/^\.\//, '');
    if (!p) return false; // a blank entry is not a known coordination path — fail closed
    return prefixes.some((root) => (root.endsWith('/') ? p.startsWith(root) : p === root));
  });
}

// plan 3959 T2: re-export shim for every name moved to scripts/coord/review-markers.mjs, so no
// existing importer of THIS module breaks (removed once the program's later step retires this
// shim). Covers the session-entry protocol, the marker-family primitives, and the
// findings-sidecar/disposition machinery.
export {
  isArchiveSessionPath,
  isSessionEntryPath,
  sessionEntryPathspec,
  SESSION_BRANCH_LINE_PATTERN,
  sessionEntryAnchor,
  sessionEntryOwnerSlug,
  rankSessionFiles,
  pickSessionFile,
  resolveSessionEntry,
  assertSessionEntryOwner,
  sessionEntryOwnerMessage,
  ambiguousSessionEntryMessage,
  sameCommitSha,
  REVIEW_METHODS,
  REVIEW_FANOUT_METHODS,
  REVIEW_PROVENANCE_UNDECLARED,
  MARKER_FAMILIES,
  normalizeMarkerPatchId,
  markerRegExp,
  parseMarkerAny,
  markerIdentityMatch,
  normalizeFindingIdentity,
  findingKey,
  malformedFindingPathText,
  malformedFindingEntry,
  normalizeRounds,
  normalizeFindingTags,
  isMustFixFinding,
  deferredByTagDisposition,
  classifyFinding,
  findingBlocksLand,
  normalizeDisposition,
  parseFindingsRecord,
  findingsSidecarPath,
  planIdInTree,
} from './review-markers.mjs';

// The single "this diff carries source-code that needs a code-review verdict" predicate, shared by
// reviewSeam (the land gate) and every other caller that asks whether a diff needs review, so they
// can NEVER drift (a drift would silently disagree on whether a diff needs review — review
// [2]/[4]/[6]). The body lives in scripts/coord/reviewable-paths.mjs (plan 5742 S8); this export
// stays so every existing importer of done-worktree-lib keeps its door.
export function isReviewableDiff(changedFiles) {
  return isReviewablePathList(changedFiles);
}

// How a review verdict gets recorded (plan 5742 R1/S13), named by the REVIEW_NEEDED halt: the
// /gpt-review runner records its own verdict; the tiers with no runner write a self-attested record.
export const RECORD_REVIEW_HOWTO =
  'Run /gpt-review (its runner records the verdict itself) or /claude-review (its Workflow finish step writes the runner record; nothing to record by hand), or, for a review tier with no runner, ' +
  'record it after reviewing: node scripts/record-review.mjs <PASS|NITS|BUGS-FOUND> ' +
  '--review-method <self-read|substitute|code-review> [--findings <file>].';

/**
 * Mirrors the SKILL.md step-2.5 trigger probe. recordedVerdict: 'PASS'|'NITS'|'BUGS-FOUND'|null —
 * the verdict of a review record that is CURRENT for the tip (plan 5742 B1), else null.
 * `stale` (optional, reason text only): `{ verdict, recordedPatchId, tipPatchId }` when a record
 * exists but reviewed other reviewable content than the tip carries.
 */
export function reviewSeam(changedFiles, recordedVerdict, { stale = null } = {}) {
  if (!isReviewableDiff(changedFiles)) return null;
  // plan 1205: ANY recorded verdict (PASS / NITS / BUGS-FOUND) clears the review-needed
  // seam — a verdict means the review ran. BUGS-FOUND no longer hard-blocks HERE (it used
  // to re-surface REVIEW_NEEDED, which pushed sessions to downgrade to NITS or stay silent
  // about a bug they did not fix). Instead the findings-as-data gate (findingsGate, below)
  // now requires each reported finding to be DISPOSITIONED — filed as a plan, fixed, or
  // waved — so a known bug can land iff a plan is filed for it ("file a plan, then land").
  // Only the ABSENCE of any current verdict (null) still halts here.
  if (recordedVerdict === 'PASS' || recordedVerdict === 'NITS' || recordedVerdict === 'BUGS-FOUND')
    return null;
  const why = stale
    ? `the recorded review (${stale.verdict} @ patch-id ${stale.recordedPatchId}) covers other ` +
      `reviewable content than this tip (patch-id ${stale.tipPatchId}): commits changed reviewable ` +
      `paths after it, so the delta needs a review.`
    : 'source-code paths in diff need a code-review verdict and no review is recorded for this plan.';
  return seam(SEAM.REVIEW_NEEDED, `${why} ${RECORD_REVIEW_HOWTO} Then re-invoke done-worktree.`, {
    recordedVerdict,
  });
}

// plan 5742 B1: the enqueue-time readiness refusal (plan 2170 Ship 1) is gone with the session-entry
// review marker it re-checked. The review seam above reads the ONE review record, keyed by the
// reviewable-path patch-id; a branch that changes after review changes the key and halts there.

// plan 3959 T2: the findings-sidecar/disposition machinery moved to scripts/coord/review-markers.mjs.
// plan 3959 T2: findingsSidecarPath + planIdInTree moved to scripts/coord/review-markers.mjs.

// The findings-as-data land gate (plan 1205). Returns a FINDINGS_OPEN seam when the land
// must halt, else null. Inputs (plan 5742 B1):
//   record          — the review record that is CURRENT for the tip (the land's one record read
//                     decides currency, once), or null (none recorded, or stale: REVIEW_NEEDED owns
//                     that). Its `findings[]` carry their own dispositions.
//   planExists(id)  — boolean: does plan <id> exist (refs/plans or a plan folder)? Defaults to
//                     `() => false` (CONSERVATIVE — an unverified plan ref counts as dangling, so
//                     a caller that forgets a real checker FAILS CLOSED, never silently passes).
// Open, dangling and malformed findings halt; a record with no findings (PASS) never gates here.
// There is no "no findings attached" branch: a non-PASS record carries its findings in the same
// write (S13), and its verdict is computed from them (S9).
export function findingsGate(record, planExists = () => false) {
  if (!record || !Array.isArray(record.findings) || record.findings.length === 0) return null;
  const open = [];
  const dangling = [];
  const malformed = [];
  for (const [index, rawFinding] of record.findings.entries()) {
    const f = findingWithCanonicalKey(rawFinding, index);
    // plan 3623 item 4/5: the halt decision goes through the SAME predicate record-review's
    // openCount uses (findingBlocksLand) — the old `if (!isMustFixFinding(f)) continue;` here
    // skipped the dangling-plan check for every advisory finding too, because it opened the loop
    // instead of gating only the 'open'/undispositioned bucket. Bucketing below reuses the SAME
    // classification (finding 2a1680) instead of re-deriving it via a second classifyFinding call.
    const { cls, blocks } = classifyAndBlocks(f, planExists);
    if (!blocks) continue;
    if ('malformedIndex' in f) {
      malformed.push(f);
      continue;
    }
    if (cls === 'dangling') dangling.push(f);
    else open.push(f); // cls === 'open' — blocks already proved isMustFixFinding(f)
  }
  if (open.length === 0 && dangling.length === 0 && malformed.length === 0) return null;
  const fmt = (f) => `  [${f.key}] ${f.file}${f.line != null ? ':' + f.line : ''} — ${f.summary}`;
  const parts = [];
  if (open.length > 0)
    parts.push(
      `${open.length} review finding${open.length === 1 ? '' : 's'} not yet dispositioned:\n` +
        open.map(fmt).join('\n'),
    );
  if (dangling.length > 0)
    parts.push(
      `${dangling.length} finding${dangling.length === 1 ? '' : 's'} reference a plan that does not exist:\n` +
        dangling.map((f) => `${fmt(f)}  (plan ${f.disposition.planId})`).join('\n'),
    );
  if (malformed.length > 0)
    parts.push(
      `${malformed.length} malformed finding ${malformed.length === 1 ? 'entry blocks' : 'entries block'} landing and cannot be dispositioned; repair the review record:\n` +
        malformed.map((f) => `  ${f.malformedReason}`).join('\n'),
    );
  return seam(
    SEAM.FINDINGS_OPEN,
    `every review finding must be dispositioned before landing (operator directive 2026-06-30 — ` +
      `"pre-existing" is not an exemption). For each open finding choose one:\n` +
      `  • file a plan and link it:  node scripts/record-review.mjs disposition <key> --plan <id>\n` +
      `  • it was fixed in this diff: node scripts/record-review.mjs disposition <key> --fixed\n` +
      `  • consciously not doing it:  node scripts/record-review.mjs disposition <key> --wontfix "<reason>"\n` +
      `then re-invoke done-worktree (bare — the gate re-reads the record; there is no --resume skip).\n\n` +
      parts.join('\n\n'),
    {
      open: open.map((f) => f.key),
      dangling: dangling.map((f) => f.key),
      malformed: malformed.map((f) => f.malformedIndex),
    },
  );
}

// plan 8478: the land's one line on must-fix findings closed by hand in the current review record,
// or null when there are none. Information only: findingsGate alone decides whether a land stops.
// A finding with no `closure`, or one that describes another answer, was closed by a checkout that
// did not record it: it is counted, but never as unchanged.
export function handClosedMustFixLine(record) {
  const closed = (record?.findings ?? []).filter(isMustFixFinding);
  const wontfix = closed.filter((f) => f.disposition?.type === 'wontfix');
  const fixed = closed.filter((f) => f.disposition?.type === 'fixed');
  const onDebtList = wontfix.filter((f) => pointsAtDebtList(f.disposition)).length;
  const unchanged = fixed.filter(
    (f) => f.closure?.answer === 'fixed' && f.closure.fileChanged === false,
  ).length;
  const parts = [];
  if (wontfix.length)
    parts.push(
      `${wontfix.length} won't fix` + (onDebtList ? ` (${onDebtList} left on a debt list)` : ''),
    );
  if (fixed.length)
    parts.push(
      `${fixed.length} marked fixed` +
        (unchanged ? ` (${unchanged} with its file unchanged since the review)` : ''),
    );
  return parts.length
    ? `findings gate: must-fix findings closed by hand: ${parts.join(', ')}`
    : null;
}

// plan 3961 T2.5: the STATUS_FLIP knowledge-of-record land gate (plan 1074/2043/2069) — CLOSED,
// ROUTINE_FLIPS, isGuardedFlip, rowHasStatusRationale, TERMINAL_STATUSES, and
// findStatusFlipViolations itself — moved to scripts/project/land-seams.mjs (statusFlipSeam moved
// with it; see that module's own header). `groupRowsById` right below stays HERE: it is also used
// by findWorldClaimFlips (conclusionReviewSeam's own detector), which is T2.6's move, not this
// one's.

// Groups rows by id into an ARRAY of every row sharing that id, not the last-write-wins
// single row a plain `Map.set` collapse gives you. Shared by both flip-detection
// functions' base-side views (plan-2069 review): a last-write-wins Map silently
// drops a duplicate-id BASE row, which is harmless for the normal head-comparison
// lookup (still uses the last occurrence, same as before) but was a real gap for the
// residual-deletion walk — if the surviving duplicate happened to be terminal/
// unestablished while a dropped sibling was not, a genuine deletion of that id cleared
// the gate silently. Grouping keeps every sibling's info available to that walk.
// plan 3961 T2.5: exported (was module-private) — findStatusFlipViolations (now
// scripts/project/land-seams.mjs) is the other consumer.
export function groupRowsById(rows) {
  const groups = new Map();
  for (const r of rows) {
    if (!r || !r.id) continue;
    if (!groups.has(r.id)) groups.set(r.id, []);
    groups.get(r.id).push(r);
  }
  return groups;
}

// Pure: does the diff touch the record-row seed surface — the monolith OR (plan 1300,
// post-flip) a per-record shard file? Layout-pattern match, not a configured root, so
// the lib stays pure and config-free; a manifest-only diff (chains/country order)
// can't flip a row field. ONE copy shared by statusFlipSeam + conclusionReviewSeam
// (review 2033 [2]: a third copy-pasted regex pair would let the gates drift blind on
// the next shard-layout change).
// `shardIdPattern` (plan 3960 review fix): an optional override of coord-config.mjs's
// `shardIdPattern` default, mirroring shardFileRx/seedScopeOf's own seam above — omitted, this
// matches on the module's own SHARD_REL_SRC (today's exact default, byte-identical); provided, the
// record-row surface test tracks the SAME configured layout the mutex (seedScopeOf) and the gate
// readers (readShardGateViews) already use, so a custom shardIdPattern is recognized here too.
export function seedSurfaceTouched(changedFiles, shardIdPattern, seedLaneFile = null) {
  const shardRelSrc = shardIdPattern
    ? deriveShardPatterns(shardIdPattern).shardRelSrc
    : SHARD_REL_SRC;
  const shardTailRx = new RegExp(`/seed/${shardRelSrc}$`);
  const isMonolith = monolithMatcher(seedLaneFile);
  return (changedFiles || []).some((f) => isMonolith(f) || shardTailRx.test(f));
}

// plan 4172: the ONE monolith-file matcher, from the configured `seedLaneFile` (coord.config.json)
// instead of a literal filename. Matches any path ending in that file's basename — the same
// suffix semantics the old literal regex had, so a monolith resurrected at a different directory
// is still caught. null/absent seedLaneFile → matches nothing (a project with no monolith).
export function monolithMatcher(seedLaneFile) {
  if (!seedLaneFile) return () => false;
  const base = String(seedLaneFile).replace(/\\/g, '/').split('/').pop();
  return (f) => typeof f === 'string' && f.endsWith(base);
}

// The gate-INVOCATION twin of seedSurfaceTouched (plan 2042 — was a third, non-identical
// inline copy in done-worktree.mjs). Deliberately BROADER: the shard arm is a configured
// directory-prefix check, not the record-row regex, because the outer seed-gate block also
// feeds the chains.json wiki signal (and per-country order.json) — a manifest-only diff must
// still invoke the gates even though it can't flip a row field. Lives HERE, beside
// seedSurfaceTouched, so a shard-layout change edits both detectors in one place instead
// of leaving the gates blind. Returns the two arms separately: monolith-in-diff selects
// the full-corpus seed views, shards-only the per-shard views.
//
export function seedGateSurfaces(changedFiles, seedShardDir, seedLaneFile = null) {
  const files = changedFiles || [];
  const monolithPaths = files.filter(monolithMatcher(seedLaneFile));
  return {
    monolithPaths,
    monolithInDiff: monolithPaths.length > 0,
    shardsInDiff: Boolean(seedShardDir) && files.some((f) => f.startsWith(`${seedShardDir}/`)),
  };
}

// plan 3961 T2.5: statusFlipSeam moved to scripts/project/land-seams.mjs alongside
// findStatusFlipViolations — see that module's own header for the full move rationale.

// ── plan 2033: conclusion-review gate for world-claim seed writes ─────────────
// The fields whose seed value IS a claim about external reality — liveness, record
// type, chain/brand attribution, booking-platform identity — used to live here as one exported
// const (the GATE1_PIPELINE_FIELDS pattern, claim-plan-lib.mjs), deliberately NOT the whole
// VerifiableFieldSchema enum: contact data, prices, hours etc. are observations the diff-review
// ladder already covers; these are the CONCLUSIONS the 2026-07-18 retrospective showed no gate
// reviews. Plan 3961 T2.6 moved the list itself OUT of this module and into configuration —
// `coord.config.json -> land.worldClaimFields` (vetapp's own config still carries the same five:
// operationalStatus, clinicConfirmation, chainId, bookingPlatform, externalId) — because the
// seam's MECHANISM below is generic over sharded record files and only the field list is project
// vocabulary. `findWorldClaimFlips`/`conclusionReviewSeam` now take it as a required parameter.

// A base value that does NOT yet constitute an established world claim. Overwriting
// one of these is a FIRST attribution (a null→value backfill, an unverified→veterinary
// confirmation, an unknown→active promote) — routine pipeline writes, not conclusion
// overwrites. Gating them would fire the seam on every enrichment land, normalise the
// waiver, and decay the gate to a toothless advisory (the wikiCheckpointNeeded
// narrowness argument). The plan-767 template — an established verdict overwritten
// while every named source agreed — is squarely inside the guarded set.
const UNESTABLISHED_VALUES = new Set([null, undefined, '', 'unknown', 'unverified']);

// Pure: find rows whose established world-claim field value CHANGED between the base
// and head seed views. Only transitions count (a brand-new row is an attribution, not
// an overwrite); value→null counts (a de-attribution — "no longer chain X" — is as
// much a world claim as the attribution was). A base row ABSENT from head is reported
// as one '(row)' present→deleted flip when it carried any established world-claim
// value (review 2033 [0]: a delete-and-recreate/re-key edit would otherwise vanish
// from the head view and silently bypass the gate — the seed convention is
// tombstoning, so an outright row deletion is exactly the shape that deserves the
// adversarial look; a legit dedup removal clears via review or the --resume waiver).
// baseRows/headRows are parsed seed record arrays; a non-array (unreadable seed)
// yields [] so the gate fails OPEN (validate-seed guards parse errors separately,
// same contract as STATUS_FLIP).
// plan 3282 / plan 5729: the caller guarantees baseRows is never null-from-an-unresolved-merge-base —
// the land snapshot refuses that case (PREFLIGHT_FAIL) before any seed gate runs.
// `worldClaimFields` (plan 3961 T2.6): REQUIRED, no default — the guarded field list moved to
// `coord.config.json -> land.worldClaimFields`, so a caller that forgets to pass it gets a thrown
// Error naming the parameter rather than silently seeing "the five" (a stale hardcode) or
// silently seeing "none" (a gate that quietly never fires). validateWorldClaimFields is the one
// check shared with conclusionReviewSeam below.
function validateWorldClaimFields(worldClaimFields) {
  if (!Array.isArray(worldClaimFields)) {
    throw new Error(
      'findWorldClaimFlips/conclusionReviewSeam: worldClaimFields must be an array (pass ' +
        "coord.config.json's land.worldClaimFields — there is no default)",
    );
  }
}

export function findWorldClaimFlips(baseRows, headRows, worldClaimFields) {
  validateWorldClaimFields(worldClaimFields);
  if (!Array.isArray(baseRows) || !Array.isArray(headRows)) return [];
  const baseGroups = groupRowsById(baseRows);
  const seenIds = new Set();
  const flips = [];
  for (const cur of headRows) {
    if (!cur || !cur.id) continue;
    seenIds.add(cur.id);
    const prevGroup = baseGroups.get(cur.id);
    if (!prevGroup) continue; // new row — an attribution, not an overwrite
    const prev = prevGroup[prevGroup.length - 1];
    for (const field of worldClaimFields) {
      const from = prev[field] ?? null;
      const to = cur[field] ?? null;
      if (UNESTABLISHED_VALUES.has(from)) continue; // first attribution — routine
      if (from === to) continue;
      flips.push({ id: cur.id, name: cur.name || cur.id, field, from, to });
    }
  }
  for (const [id, group] of baseGroups) {
    if (seenIds.has(id)) continue; // still present in head — not a deletion
    // A duplicate-id base group must not silently lose an established sibling: flag
    // the deletion if ANY row sharing this id carried an established world-claim value.
    const establishedRow = group.find((r) =>
      worldClaimFields.some((f) => !UNESTABLISHED_VALUES.has(r[f] ?? null)),
    );
    if (establishedRow)
      flips.push({
        id,
        name: establishedRow.name || id,
        field: '(row)',
        from: 'present',
        to: 'deleted',
      });
  }
  return flips;
}

// scripts/record-conclusion.mjs stores the verdict and mandatory audit detail on coord/reviews.
// A record is current when its key equals the tip’s conclusion key.

// plan 6563: the refuter settles the doubts it can before it records one. The project runbook
// lists the checks for each world-claim field; the long form lives there.
export const UNDERDETERMINED_RULE =
  'Before recording UNDERDETERMINED, the refuter runs the checks the project runbook lists for the ' +
  'changed field; UNDERDETERMINED names a check that could not be run or that disagrees, never one ' +
  'that was not tried.';

// Pure: the CONCLUSION_REVIEW seam. Fires when the seed diff overwrites an established
// world-claim field AND no fresh UPHELD verdict covers the current tip. recordedVerdict
// is the current record verdict or null. Only UPHELD clears: a
// recorded REFUTED must not land (the conclusion failed its own review — fix the seed
// or re-review), and an UNDERDETERMINED names the missing source to chase; both halt
// loudly with the recorded verdict named, leaving --resume CONCLUSION_REVIEW as the
// conscious operator waiver.
export function conclusionReviewSeam(
  changedFiles,
  baseRows,
  headRows,
  recordedVerdict,
  shardIdPattern,
  worldClaimFields,
  seedLaneFile = null,
) {
  validateWorldClaimFields(worldClaimFields);
  if (!seedSurfaceTouched(changedFiles, shardIdPattern, seedLaneFile)) return null;
  const flips = findWorldClaimFlips(baseRows, headRows, worldClaimFields);
  if (flips.length === 0) return null;
  if (recordedVerdict && recordedVerdict.verdict === 'UPHELD') return null;
  const lines = flips.map(
    (f) =>
      `  - ${f.name} (${f.id}): ${f.field} ${JSON.stringify(f.from)} → ${JSON.stringify(f.to)}`,
  );
  const recordedNote = recordedVerdict
    ? `A conclusion review IS recorded for this tip — verdict ${recordedVerdict.verdict}` +
      (recordedVerdict.detail ? ` (${recordedVerdict.detail})` : '') +
      (recordedVerdict.verdict === 'REFUTED'
        ? ` — a REFUTED conclusion must not land: fix the seed rows (or re-run the refuter if the refutation was wrong), re-record, and re-invoke.`
        : ` — chase the named missing source, re-run the refuter, and re-record; only UPHELD clears the gate. ` +
          UNDERDETERMINED_RULE)
    : `No conclusion review is recorded for this tip. Run ONE adversarial refuter (Sonnet-tier) over the ` +
      `plan body + the seed diff + the verification note, prompted to REFUTE the conclusion: name a source ` +
      `that could contradict the claim, and state what question the gathered evidence does NOT answer ` +
      `(the plan-767 template: sources proved the named brand absent, not the premises empty). ` +
      `${UNDERDETERMINED_RULE} Then record ` +
      `the verdict: node scripts/record-conclusion.mjs <UPHELD|REFUTED|UNDERDETERMINED> "<missing-source / ` +
      `unanswered-question line>" (run from inside the worktree, after the final commit).`;
  return seam(
    SEAM.CONCLUSION_REVIEW,
    `the seed diff OVERWRITES an established world-claim field (${worldClaimFields.join(', ')}) — a ` +
      `claim about external reality whose CONCLUSION (not just the diff) needs one adversarial look before ` +
      `it reaches master (plan 2033; the review ladder reviews diffs, and every judgment failure in the ` +
      `2026-07-18 retrospective was operator-caught, zero gate-caught). ${recordedNote} ` +
      `--resume CONCLUSION_REVIEW is the explicit operator-waiver valve (only after confirming the ` +
      `conclusion is genuinely sound):\n${lines.join('\n')}`,
    { flips, recordedVerdict: recordedVerdict || null },
  );
}

// scripts/record-wiki.mjs stores WROTE or SKIP and its detail on coord/reviews.
// A record is current when its key equals the tip’s wiki key; a pure rebase or
// merge of origin/master needs no repin. SKIP requires a reason.

// plan 3961 T2.5: WIKI_SUBJECT_PATTERNS and wikiCheckpointNeeded moved to
// scripts/project/land-seams.mjs alongside wikiCheckpointSeam — see that module's own header.

// Key-order-insensitive JSON serialization: object keys are sorted recursively, array
// order is preserved (a reordered array IS a real change). Used by BOTH pagedClinicChanged
// and chainsChanged (in done-worktree.mjs) so a key-reorder-only seed re-serialization does
// not spuriously trip WIKI_CHECKPOINT (finding [6]). Inputs are JSON-parsed seed values →
// no undefined/function values.
export function canonicalJSON(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJSON).join(',') + ']';
  if (value && typeof value === 'object') {
    return (
      '{' +
      Object.keys(value)
        .sort()
        .map((k) => JSON.stringify(k) + ':' + canonicalJSON(value[k]))
        .join(',') +
      '}'
    );
  }
  return JSON.stringify(value);
}

// Pure: did any record that HAS a wiki page change between base and head? The
// per-record-page analogue of chainsChanged. hasPage(id) is injected (the spine
// passes existsSync over the project's per-record wiki dir; tests stub it). Compares ONLY the
// paged subset, so it stays cheap and can't normalise SKIP across the plain rows.
// Compares a canonical (sorted-key) serialization, so a key-reorder-only seed
// re-serialization does not spuriously trip the checkpoint (finding [6]).
// plan 3282 / plan 5729: the caller guarantees baseClinics is never null-from-an-unresolved-merge-base —
// the land snapshot refuses that case (PREFLIGHT_FAIL) before any seed gate runs.
export function pagedClinicChanged(baseClinics, headClinics, hasPage) {
  if (!Array.isArray(baseClinics) || !Array.isArray(headClinics)) return false;
  const subset = (rows) => {
    const m = new Map();
    for (const c of rows) {
      if (c && c.id && hasPage(c.id)) m.set(c.id, canonicalJSON(c));
    }
    return m;
  };
  const b = subset(baseClinics);
  const h = subset(headClinics);
  const ids = new Set([...b.keys(), ...h.keys()]);
  for (const id of ids) {
    if (b.get(id) !== h.get(id)) return true;
  }
  return false;
}

// plan 3961 T2.5: STAMP_ONLY_PRICE_FIELDS, stripStampOnlyPriceFields, changedPriceClinics
// (plan 1165/2737/3130's JS land price-gate cohort) and wikiCheckpointSeam all moved to
// scripts/project/land-seams.mjs -- see that module's own header for the full move rationale and
// what stayed shared here (seedSurfaceTouched, groupRowsById, canonicalJSON, seam, pagedClinicChanged).

// plan 3959 T2: the prod-deploy cluster (DEPLOY_FAILURE_STATUSES through
// uniformManualDeployOutcome — PROD_DEPLOY_SERVICES, deploySeam, worstDeployStatus,
// mapRailwayDeployStatus, isManualDeployMode, manualDeployNotice, postDeploySmokeNotice,
// manualDeployReportStatus, missingDeployCredentialSummary, manualServicesNotTriggered,
// applyTriggerOutcomes, uniformManualDeployOutcome) moved to scripts/project/deploy.mjs — 100%
// vetapp-specific (market/service vocabulary), so it lives in the PROJECT layer, not coord.
// Re-exported below so no existing importer of this module breaks.
// plan 4096 T2: the re-export is GONE. A core module may not import a project one, and these
// names are PASS-THROUGHS — nothing in this file reads any of them. Import the prod-deploy
// cluster from scripts/project/deploy.mjs, which owns it.

// plan 3961 T2.5: findStatusFlipViolations/statusFlipSeam, wikiCheckpointNeeded/
// wikiCheckpointSeam, and changedPriceClinics/STAMP_ONLY_PRICE_FIELDS moved to
// scripts/project/land-seams.mjs (see this file's own comments above, in place of each moved
// function, for what stayed and why). Re-exported below so no existing importer of this module
// breaks (done-worktree.mjs's `L.findStatusFlipViolations` etc., record-review.mjs's
// `wikiCheckpointNeeded`, and every done-worktree-lib.test.mjs import of these names).
// plan 4096 T2: the re-export is GONE, for the same reason as the deploy block above. Import
// these from scripts/project/land-seams.mjs, which owns them. (`wikiCheckpointNeeded` also
// left THAT module: its subject patterns are coord.config.json data now and the predicate
// lives in scripts/coord/wiki-checkpoint.mjs, which land-seams.mjs re-exports.)

// plan 3961 T2.7c: the land trust gate's merge-base baseline data/filters — TRUST_GATE_ENTRY_FILES
// through changedConsensusIds — moved to scripts/project/land-gate-price-trust.mjs, alongside
// stageTrustGateBaseCode/runPriceTrustGate (plan 3961 T2.4), their only real consumers. Re-exported
// below so no existing importer of this module breaks (done-worktree.test.mjs's imports of these
// names).
// plan 4096 T2: the re-export is GONE, for the same reason as the two blocks above. Import
// these from scripts/project/land-gate-price-trust.mjs, which owns them.

// plan 4096 T1/S9: the `export { pytestPreflightNeeded }` re-export is GONE — import it from
// scripts/project/land-gate-pytest.mjs, which owns it.

// ── plan 502: index.lock backoff + exhaustion typing ──────────────────
// The old gitMain budget (9×300ms ≈ 2.7s) was routinely exhausted at peak 6–7-
// session contention on the shared .git. Exponential backoff, ~24s total, first
// retry fast (most collisions clear in milliseconds).
export const LOCK_RETRY_DELAYS_MS = [300, 600, 1200, 2400, 4800, 5000, 5000, 5000];

// The git failure shapes that mean "another process holds a .git lock" — transient
// contention, safe to retry — as opposed to a genuine error. Mirrors coord-git's
// LOCK_RX discipline: the "unable to create" alternative requires the quoted
// `'…*.lock'` path git emits, so an unrelated FS "unable to create" error is NOT
// mistaken for contention (and retried/mislabeled "transient" for 24s).
export function isIndexLockContention(msg) {
  return /index\.lock|unable to create '.*\.lock'|another git process|could not lock/i.test(
    String(msg || ''),
  );
}

// Tag an exhausted git-index retry budget as a TYPED error (.reason) so the spine's merge-step
// typed-error catch converts it to a recoverable LAND_BLOCKED seam instead of a raw stack trace.
// Mutates + returns the original error (stack preserved). plan 960: this now covers BOTH exhaustion
// causes gitMain retries — index.lock CONTENTION (a sibling session holds the lock) AND a transient
// index-WRITE failure (`unable to write new index file`, e.g. an antivirus/file-lock briefly holding
// `.git/index`) — so the message names both rather than mislabelling an AV write-stall as a sibling
// lock collision. Recovery is identical for both (re-run; the already-landed branch is detected).
export function markLockExhausted(e, detail) {
  e.reason = 'index-lock-exhausted';
  e.message =
    'git index/ref write blocked past the retry budget — either index.lock contention from sibling ' +
    'sessions on the shared .git, a transient `.git/index` write failure (e.g. an antivirus / ' +
    'file-lock briefly holding the index), or a ref-lock race (a sibling kept moving local HEAD ' +
    'during the retries). Transient, NOT a real failure. Safe to re-run ' +
    `done-worktree (an already-landed branch is detected and the re-merge skipped). (${String(detail || '').trim()})`;
  return e;
}

// ── plan 960/980: transient index-WRITE failure classifiers (distinct from .lock CONTENTION) ──
// These three were born here for done-worktree's PRIVATE gitMain (plan 960), but the SAME transient
// index-write crash class can hit ANY coord script that routes through coord-git's gitWithLockRetry.
// Plan 980 lifts them to the single coord-git definition (the natural home alongside
// isNonFastForward) and RE-EXPORTS them here so every existing
// `L.isTransientIndexWrite` / `L.isNothingToCommit` / `L.isMvBadSource` call site in done-worktree.mjs
// (and this module's tests) keeps working against one source of truth — no duplicated regex to drift.
// They are pure string predicates and coord-git executes NO IO at import, so re-exporting them keeps
// this module's "total function" / unit-testable contract intact.
//   - isTransientIndexWrite: git did the work (commit object + ref move, or the working-tree rename)
//     then failed the final `.git/index` write ("…unable to write new index file"). gitMain retries it.
//   - isNothingToCommit: the half-land's retried commit finds nothing staged — tolerated AFTER
//     confirming the close-out commit is at HEAD (closeOutCommitAtHead), never a bare "nothing to commit".
//   - isMvBadSource: the half-move's retried `git mv` dies "bad source" because src already moved —
//     tolerated only when the move demonstrably happened (src absent, dest present).
//   - isRefLockRace (plan 983): a sibling moved local HEAD between this commit's HEAD-read and its
//     ref-write ("cannot lock ref 'HEAD': is at X but expected Y") — the commit did NOT land, so
//     gitMain retries it; re-reading the now-current HEAD on the next attempt succeeds.
//   - isRefUpdateRace (plan 2471): the fetch-side analogue — a sibling advanced origin/master
//     between gitMain's fetch's read and write of the remote-tracking ref ("fetching ref … failed:
//     incorrect old value provided"). Added here so gitMain's OWN retry loop (a separate
//     implementation from coord-git's gitWithLockRetry) covers the same transient on its
//     highest-contention call site — the pre-merge assertLandable TOCTOU re-check, routed through
//     gitMain, not land-lib's run() (sonnet-review high finding on this plan's own diff).
export {
  isTransientIndexWrite,
  isNothingToCommit,
  isMvBadSource,
  isRefLockRace,
  isRefUpdateRace,
} from './coord-git.mjs';

/** The "finally" predicate: is this land's 🟢 LANDING board row set and not yet released? */
export function mutexHeld(state) {
  return state.lane === 'seed' && state.landingRowSet === true && state.landingRowReleased !== true;
}

// plan 674: is the land IRREVERSIBLY complete — the merge on origin/master (`mergeSha`) AND the
// close-out committed+pushed (`closedOut`, set at the end of closeOut after the push + mutex
// release + dequeue)? When true, a throw from the best-effort tail (carry-forward mint) or from
// teardown must be reported as success-with-teardown-errors (exit 0), NOT a CRASH / exit 255 —
// the plan-665 G4 false-failure that reads as a failed land and can drive a clobbering hand-merge
// (classically: on Windows the worktree dir could not be removed because it was the spine's cwd).
// When false (pre-merge, OR close-out half-done) a throw is a genuine crash and is rethrown so the
// operator re-runs (the already-landed re-run path then finishes the bookkeeping).
export function landFullyCompleted(state) {
  return Boolean(state && state.mergeSha && state.closedOut);
}

// plan 850: the merge sha a CRASH sidecar should record. state.mergeSha is authoritative —
// it is assigned right after mergeToMaster returns. But mergeToMaster can throw AFTER the
// ephemeral push has reached origin/master but BEFORE that assignment (a post-push fetch/sync
// overflow or any post-push throw), so the merge demonstrably landed yet state.mergeSha is still
// null. The crash path then probes origin for the real sha and passes it as `recovered`. Recording
// it makes the sidecar read "landed (teardown incomplete)" instead of the plan-844 "mergeSha:null"
// that the documented recovery (`docs/coord/plan-lanes.md`) reads as "nothing merged" —
// inviting a clobbering hand-merge of work that already shipped. The authoritative value always wins.
export function crashResultMergeSha(state, recovered) {
  return (state && state.mergeSha) || recovered || null;
}

// ── Carry-forward disposition + waiting-blocked promotion ─────────────

// A bullet is "decided" if it already names where it goes (SKILL.md step-5 speed rule).
const DISPOSITION_RE =
  /(→|->)\s*(open new plan|shipped in|won't fix|won’t fix|folded into|already)|\bwon['’]t fix\b/i;

// plan 6460: the ONE owner of "which lines of a Carry-forward section are items", shared by the
// session-entry reader and the plan-body reader in done-worktree.mjs so the two cannot drift.
// Keeps `-`, `*`, `1.` and `1)` lines in order; a numbered marker is rewritten to `- `
// (indentation kept) so the classifier and the minted plan title see one shape. `numbered` is
// the subset of `items` that came from a numbered line; `isNumbered[i]` flags `items[i]` (so a
// dash item and a numbered item with the same text are never confused).
const CF_ITEM_RE = /^\s*(?:[-*]|\d+[.)])\s+/;
const CF_NUMBERED_RE = /^(\s*)\d+[.)]\s+/;
export function carryForwardItemLines(lines) {
  const items = [];
  const numbered = [];
  const isNumbered = [];
  for (const raw of lines ?? []) {
    const l = String(raw);
    if (!CF_ITEM_RE.test(l)) continue;
    const num = CF_NUMBERED_RE.test(l);
    const item = num ? l.replace(CF_NUMBERED_RE, '$1- ') : l;
    items.push(item);
    isNumbered.push(num);
    if (num) numbered.push(item);
  }
  return { items, numbered, isNumbered };
}

// plan 6574: the ONE owner of "where a carry-forward section starts and stops", shared by the
// session-entry reader and the plan-body reader in done-worktree.mjs. Pure: `fenced[i]` is a
// per-line boolean (true on a fence line or inside fenced code) the caller builds from its fence
// scanner, so this file imports nothing new. A heading counts when it starts a line outside
// fenced code, has level 2 to 6 and a space or tab after the hashes, and its title starts with
// one of the section names with no word character, apostrophe or hyphen straight after.
// `listEnd` is the next heading of any level; `end` is the next heading of the same or a higher
// level. A heading inside an open section opens no second section.
const CF_SECTION_HEAD_RX = /^(#{1,6})[ \t]+(.*?)[ \t]*#*[ \t]*$/;
const CF_SECTION_NAME_RX = /^(?:Carry-forwards?|What['\u2019]?s left|Remaining)(?![\w'\u2019-])/i;
export function carryForwardSections(lines, fenced) {
  const ls = lines ?? [];
  const heads = [];
  for (let i = 0; i < ls.length; i++) {
    if (fenced?.[i]) continue;
    const m = CF_SECTION_HEAD_RX.exec(String(ls[i]).replace(/\r$/, ''));
    if (m) heads.push({ i, level: m[1].length, title: m[2] });
  }
  const out = [];
  let coveredUntil = -1;
  for (let h = 0; h < heads.length; h++) {
    const { i, level, title } = heads[h];
    if (i < coveredUntil) continue;
    if (level < 2 || !CF_SECTION_NAME_RX.test(title)) continue;
    const nextAny = heads[h + 1];
    const nextSame = heads.slice(h + 1).find((x) => x.level <= level);
    const section = {
      level,
      title,
      start: i,
      listEnd: nextAny ? nextAny.i : ls.length,
      end: nextSame ? nextSame.i : ls.length,
    };
    out.push(section);
    coveredUntil = section.end;
  }
  return out;
}

// plan 6574: the items of one section from carryForwardSections. Every item between `start` and
// `listEnd` counts as carryForwardItemLines returns it; between `listEnd` and `end` (under a
// sub-heading) only an item that names a disposition counts. Fenced lines are never items.
export function carryForwardSectionItems(lines, fenced, section) {
  const ls = lines ?? [];
  const take = (from, to) => {
    const part = [];
    for (let i = from; i < to; i++) if (!fenced?.[i]) part.push(ls[i]);
    return carryForwardItemLines(part);
  };
  const head = take(section.start + 1, section.listEnd);
  const sub = take(section.listEnd, section.end);
  const items = [...head.items];
  const numbered = [...head.numbered];
  const isNumbered = [...head.isNumbered];
  sub.items.forEach((item, k) => {
    if (classifyCarryForwards([item]).auto.length === 0) return;
    items.push(item);
    isNumbered.push(sub.isNumbered[k]);
    if (sub.isNumbered[k]) numbered.push(item);
  });
  return { items, numbered, isNumbered };
}

// plan 8299: an item that says "none", or names a plan number, a debt ledger or "(filed ...)", is
// not a follow-up without an owner. The number must follow the word "plan": a date or a count
// elsewhere in the item names nobody.
function namesItsOwner(item) {
  const t = String(item)
    .replace(/^\s*(?:[-*]|\d+[.)])\s+/, '')
    .replace(/^\[[ xX]\]\s+/, '')
    .replace(/^[\s*_~`]+/, '');
  return (
    /^(?:none|nothing)\b/i.test(t) ||
    /\bplans?\b\W{0,4}\d{3,}\b/i.test(t) ||
    /\w-debt\b/i.test(t) ||
    /\((?:already\s+)?filed\b/i.test(t)
  );
}

// A bold line, with or without a list marker, where a heading was meant.
const BOLD_LEAD_RX = /^\s*(?:(?:[-*]|\d+[.)])\s+)?\*\*/;

/**
 * plan 8299: what a session entry names as follow-ups. Pure. Every level-2 section from
 * carryForwardSections is read, else the first deeper one.
 * - `items`: from the first read section its dash items and its numbered items with a
 *   disposition; from later sections only items with a disposition, an exact repeat once.
 * - `bare`: the other items of those sections that name no owner. Printed, never filed or asked.
 * - `outside`: lines marked `→ open new plan` that are not an item of a read section.
 * - `boldHeading`: when `outside` is not empty, the first bold line that should be a heading.
 */
export function sessionFollowUps(lines, fenced) {
  const ls = lines ?? [];
  const sections = carryForwardSections(ls, fenced);
  const level2 = sections.filter((x) => x.level === 2);
  const read = level2.length ? level2 : sections.slice(0, 1);
  const items = [];
  const bare = [];
  const seen = new Set();
  read.forEach((section, n) => {
    const found = carryForwardSectionItems(ls, fenced, section);
    found.items.forEach((item, k) => {
      const key = item.trim();
      if (n > 0 && seen.has(key)) return;
      seen.add(key);
      const decided = classifyCarryForwards([item]).auto.length > 0;
      if (decided || (n === 0 && !found.isNumbered[k])) items.push(item);
      else if (!namesItsOwner(item)) bare.push(item);
    });
  });
  const inRead = (i) => read.some((x) => i > x.start && i < x.end);
  const outside = [];
  let boldHeading = null;
  for (let i = 0; i < ls.length; i++) {
    if (fenced?.[i]) continue;
    const l = String(ls[i]);
    if (carryForwardMints([l]).length && !(CF_ITEM_RE.test(l) && inRead(i))) outside.push(l.trim());
    if (
      !boldHeading &&
      !inRead(i) &&
      BOLD_LEAD_RX.test(l) &&
      CF_SECTION_NAME_RX.test(l.replace(BOLD_LEAD_RX, ''))
    )
      boldHeading = l.trim();
  }
  return { items, bare, outside, boldHeading: outside.length ? boldHeading : null };
}

export function classifyCarryForwards(bullets) {
  const auto = [];
  const ask = [];
  for (const b of bullets) {
    if (DISPOSITION_RE.test(stripEmphasis(String(b)))) auto.push(b);
    else ask.push(b);
  }
  return { auto, ask };
}

// ── Carry-forward minting (plan 406) ─────────────────────────────────
// The `auto` bucket holds EVERY disposition-named bullet, but only the ones that
// name `→ open new plan` should mint a real plan. The other dispositions —
// `→ shipped in <sha>`, `→ won't fix`, `→ folded into <plan>`, `→ already …` —
// are records of where the follow-up already went, so they mint NOTHING. This
// selects the mintable ones and parses each into the inputs the IO shell hands to
// `next-plan-id.mjs claim` (the same race-safe mint path the drain uses, plan 388).
const OPEN_NEW_PLAN_RE = /(→|->)\s*open new plan\b/i;
// plan 6574: a marker followed by (filed) / (filed as <id>) / (already filed) is a record of a
// follow-up already filed: it stays decided and mints nothing. Only these parenthesised forms:
// colon variants (`: filed as …`, seen once, 2026-06) collide with real titles (review rounds 2-3).
const FILED_MARKER_RE = /(?:→|->)\s*open new plan\s*\(\s*(?:already\s+)?filed\b[^)]*\)/i;
// Explicit hints only — a bracketed/parenthesised `(seed)` / `(seed, ready)` token,
// the literal `seed-write`, or a 🟥 — never a bare "seed"/"ready" word in prose (a
// title like "re-validate seed records" must NOT flip SEED-WRITE; the operator
// confirms the real banner at triage). Seed ⇒ 🟥 SEED-WRITE banner. Ready is a
// RETIRED flag (plan 1419): it no longer branches the mint destination — every
// carry-forward stub rests in pending-approval/ regardless — but is still detected
// so the done-worktree spine can surface a one-line land-report warning when a
// legacy author still writes the token.
const SEED_HINT_RE = /[([][^)\]]*\bseed\b[^)\]]*[)\]]|seed-write|seed write|🟥/i;
const READY_HINT_RE = /[([][^)\]]*\bready\b[^)\]]*[)\]]|ready-to-start|fully[- ]scoped/i;

// The bullet's title = the prose BEFORE the `→ open new plan` marker (stripped of
// the list bullet + any strike-through). When the marker leads the bullet (no
// prose before it), fall back to the descriptor after the marker, dropping a bare
// trailing plan-id token the operator may have jotted (`open new plan 340` → "").
// Emphasis (plan 6460 review): `**x**` spans are unwrapped wherever they sit (whole title,
// mid-prose, or wrapping the marker as in `1. **→ open new plan: x** — y`). A span only counts
// when its opener starts a word (line start, space or opening punctuation) and its closer ends
// one, and neither touches `/` or `*`, so a glob like `scripts/**/*.mjs` is kept. Single-star
// italic and underscore emphasis are left alone: every italic rule tried broke single-star globs
// (`*foo*`, `(*.mjs)`), and master never unwrapped them. A leading task-list checkbox
// (`[ ]` / `[x]`) is dropped too, and a title that is only markup falls back like an empty one.
const BOLD_SPAN_RE =
  /(^|[\s([\u2014\u2013:;,])\*\*(?![\s/*])(.+?)(?<![\s/*])\*\*(?=$|[\s)\]\u2014\u2013:;,.!?])/g;
const MARKUP_ONLY_RE = /^[*_\s]*$/;
function stripEmphasis(t) {
  return t.replace(BOLD_SPAN_RE, '$1$2');
}
export function carryForwardTitle(bullet) {
  let s = stripEmphasis(
    String(bullet)
      .replace(/^\s*(?:[-*]|\d+[.)])\s+/, '')
      .replace(/^\[[ xX]\]\s+/, '')
      .replace(/~~/g, '')
      .trim(),
  );
  const idx = s.search(OPEN_NEW_PLAN_RE);
  let title = (idx >= 0 ? s.slice(0, idx) : s).replace(/[\s—–:;,-]+$/u, '').trim();
  if (MARKUP_ONLY_RE.test(title)) {
    title = s
      .replace(/^.*?(?:→|->)\s*open new plan\b[:\s-]*/i, '')
      .replace(/^\d{3,}\b[\s:.-]*/, '') // drop a bare jotted plan-id
      .replace(/^[([][^)\]]*[)\]][\s:.-]*/, '') // drop a leading (seed)/(ready) hint token
      .trim();
    if (MARKUP_ONLY_RE.test(title)) title = 'carry-forward';
  }
  return title;
}

/**
 * @param {string[]} autoBullets the `auto` bucket from classifyCarryForwards
 * @returns {{title:string, mutation:'yes'|'no', ready:boolean, raw:string}[]}
 *   one entry per `→ open new plan` bullet; non-open-new-plan dispositions excluded.
 */
export function carryForwardMints(autoBullets) {
  const out = [];
  for (const b of autoBullets || []) {
    const t = stripEmphasis(String(b));
    if (!OPEN_NEW_PLAN_RE.test(t) || FILED_MARKER_RE.test(t)) continue;
    out.push({
      title: carryForwardTitle(b),
      mutation: SEED_HINT_RE.test(b) ? 'yes' : 'no',
      ready: READY_HINT_RE.test(b),
      raw: b,
    });
  }
  return out;
}

/**
 * plan 629: mint items for the AMBIGUOUS (no-disposition) carry-forward bucket — the
 * `cf.ask` bullets that would otherwise raise CARRYFORWARD_AMBIGUOUS. When a close-out
 * runs with --carryforward-defer (the autonomous drain), each undecided bullet becomes
 * its OWN pending-approval/ stub (plan 1419: every mint rests there, uniformly with
 * carryForwardMints) instead of halting the land or being silently dropped. The whole
 * bullet IS the title (there is no `→ open new plan` marker to split on, so
 * carryForwardTitle just strips the list marker); `ready` is always false (an
 * unclassified follow-up is never auto-ready, and the flag is retired regardless — see
 * READY_HINT_RE). Same output shape as carryForwardMints so the IO shell's existing
 * minting loop files these too.
 * @param {string[]} askBullets the `ask` bucket from classifyCarryForwards
 * @returns {{title:string, mutation:'yes'|'no', ready:boolean, raw:string}[]}
 */
export function ambiguousCarryForwardMints(askBullets) {
  return (askBullets || []).map((b) => ({
    title: carryForwardTitle(b),
    mutation: SEED_HINT_RE.test(b) ? 'yes' : 'no',
    ready: false,
    raw: b,
  }));
}

// plan 665 G2: the HTML-comment marker the spine writes into every carry-forward stub
// body (`<!-- carry-forward-of: <parentSlug> -->`). Exported so the writer
// (spineCarryForwardBody) and the reader (carryForwardAlreadyFiled) share ONE token.
export const CARRY_FORWARD_MARKER = 'carry-forward-of';

// plan 665 G2: idempotency for the spine's carry-forward mint. A close-out interrupted
// AFTER the merge+archive push but BEFORE/DURING the mint (e.g. a coordWrite foreign-dirt
// refusal at `next-plan-id claim`) re-runs the WHOLE close-out — the plan-651 already-landed
// short-circuit still reaches closeOut → mintCarryForwards, which is correct (an interrupted-
// before-mint close-out MUST still file its unfiled carry-forwards). Without a per-item
// "already filed?" check, though, every such re-run would mint a DUPLICATE plan. Each minted
// stub carries a `<!-- carry-forward-of: <parentSlug> -->` marker; this detects it and skips.
// The (parentSlug, itemSlug) pair is the key — itemSlug alone could collide across parents
// (two parents with a same-named follow-up). Distinguishes "mint done" (marker present) from
// "mint not done" (absent), so a resumed close-out files exactly the un-minted remainder.
// Pure: `files` = the plan store's plan paths (any status folder, incl.
// archive/ — an already-archived stub still counts as filed); `readBody(relPath)` reads one.
export function carryForwardAlreadyFiled({ files, readBody, parentSlug, itemSlug }) {
  const esc = escapeRegex(String(itemSlug));
  const rx = new RegExp(`-Other-${esc}\\.md$`); // minted filename: <id>-Other-<itemSlug>.md
  const marker = `${CARRY_FORWARD_MARKER}: ${parentSlug}`;
  for (const f of files || []) {
    const rel = String(f).trim();
    if (!rel || !rx.test(rel)) continue; // basename doesn't match this carry-forward's slug
    let body;
    try {
      body = readBody(rel);
    } catch {
      continue; // unreadable candidate → not a confirmed match, never crash the mint
    }
    if (body.includes(marker)) return true;
  }
  return false;
}

// Reverse-blocker promotion keys on the SHARED Blocked-by matcher (plan 569).
// The prior NAMED_BLOCKER_RE matched a `Blocked-by-plan:` token + the blocker's full
// FILENAME — neither of which any real plan writes (canonical token is `**Blocked-by:**`,
// blockers are named by bare id), so the auto-promoter never fired (plan 484, 2026-06-13).
// `classifyBlocked` is re-exported here so done-worktree.mjs reaches it as `L.classifyBlocked`.
export { classifyBlocked } from './blocked-by-lib.mjs';

// ── plan 692: the close-safety banner ────────────────────────────────
// The LAST stdout line of EVERY spine exit (success, seam, gateProbe abort, crash),
// so the operator — piloting ~7 parallel sessions — gets an unmistakable 🟢/🔴 "can I
// close this session?" verdict without parsing the report or the HANDOFF JSON. Pure
// (the local HH:MM + queue position are injected by the caller) so the wording is
// unit-locked. Operator-specified format (2026-06-16): 🟢 "Safe to close" on a clean
// land; 🔴 "<very short why> · HH:MM" on any pause — the reason alone is the signal,
// with the FIFO position folded in when waiting in the landing queue.

// A terse, operator-facing "why" for each seam — the red-light reason. QUEUE_WAIT
// carries the FIFO position when known (state.queuePosition); 'CRASH' is the uncaught
// top-level throw. The default returns the raw code so a future seam degrades to
// something readable rather than blank.
export function seamShortReason(code, state = {}) {
  switch (code) {
    case SEAM.QUEUE_AT_HEAD:
      return `AT HEAD — run \`node scripts/done-worktree.mjs ${state.slug || '<slug>'}\` (bare) now`;
    case SEAM.QUEUE_WAIT:
      return state.queuePosition
        ? `Waiting in queue (position ${state.queuePosition})`
        : 'Waiting in queue';
    case SEAM.REVIEW_NEEDED:
      return 'Needs code review';
    case SEAM.STATUS_FLIP:
      return 'Status flip needs rationale';
    case SEAM.CONCLUSION_REVIEW:
      return 'World-claim flip needs an adversarial conclusion review';
    case SEAM.WIKI_CHECKPOINT:
      return 'Wiki growth checkpoint';
    case SEAM.FINDINGS_OPEN:
      return 'Review findings need a plan/fix/wave';
    case SEAM.DEPLOY_FAILED:
      return 'Deploy failed';
    case SEAM.LAND_BLOCKED:
      return 'Land blocked';
    case SEAM.LAND_BLOCKED_REQUEUED:
      // plan 1528: the head slot was released to the tail.
      return 'Heavy rework — requeued to tail, finish rework during the wait';
    case SEAM.CARRYFORWARD_AMBIGUOUS:
      return 'Needs carry-forward decision';
    case SEAM.PROMOTE_AMBIGUOUS:
      return 'Needs promote decision';
    case SEAM.PREFLIGHT_FAIL:
      return 'Preflight failed';
    case SEAM.COORD_CONTENTION:
      return 'Coordination contention';
    case SEAM.ARCHIVE_UNRESOLVED:
      if (state.archiveDelivery === ARCHIVE_DELIVERY.NOT_PUSHED)
        return 'Plan file not found — nothing was pushed';
      if (state.archiveDelivery === ARCHIVE_DELIVERY.MERGED)
        return 'Plan file not found — merged, only the filing is left';
      return 'Plan file not found — cannot archive';
    case SEAM.LAND_TIMEOUT:
      return 'Land deadline reached — re-invoke';
    case 'CRASH':
      return 'Crashed — land incomplete';
    default:
      return code || 'Paused';
  }
}

// Where the merge stands when a land cannot find the plan file it must file. MERGED is said only
// when origin/master is proven to hold the merge.
export const ARCHIVE_DELIVERY = Object.freeze({
  NOT_PUSHED: 'not-pushed',
  MERGED: 'merged',
  UNCONFIRMED: 'unconfirmed',
});

// The ARCHIVE_UNRESOLVED halt text: what is missing, whether anything landed, and the way on.
// `missing` names it ("id 811", "member id 812"); `batch` drops the single-plan recovery flag. Pure.
export function archiveUnresolvedReason({
  slug,
  missing,
  delivery,
  mergeSha = null,
  batch = false,
}) {
  const rerun = `\`node scripts/done-worktree.mjs ${slug}\``;
  const what =
    `${batch ? `batch ${slug}: ` : ''}cannot resolve plan file for ${missing} under ` +
    `docs/superpowers/plans/ — not in any live status folder nor archive/. `;
  if (delivery === ARCHIVE_DELIVERY.NOT_PUSHED)
    return (
      `${what}Nothing was pushed: this land has not merged and origin/master is unchanged by it. ` +
      `Locate/restore the plan file, then run ${rerun} again; it joins the landing queue at the tail.`
    );
  if (delivery === ARCHIVE_DELIVERY.MERGED)
    return (
      `${what}The merge is on origin/master (${String(mergeSha).slice(0, 12)}); only the filing of ` +
      `the plan is unfinished. Do not merge it again. Locate/restore the plan file, then re-invoke ` +
      `${rerun} to finish the filing` +
      `${batch ? '' : ' (add --finish-close-out if its worktree is gone)'}.`
    );
  return (
    `${what}It could not be confirmed that origin/master holds the merge. Look first: ` +
    `\`git fetch origin master\`, then \`git log origin/master --fixed-strings ` +
    `--grep="Merge worktree-${slug}: "\`. Locate/restore the plan file, then re-invoke ${rerun}: it ` +
    `finishes the filing of a merge that landed, and lands one that did not.`
  );
}

// What to do when a step after a merge that reached origin fails (the filing of the plan is one).
// Pure.
export function afterMergeFailureNote({ slug, mergeSha }) {
  return (
    `done-worktree: the merge is on origin/master (${String(mergeSha).slice(0, 12)}), but a ` +
    `step after it failed. Do not merge it again. Run \`node scripts/done-worktree.mjs ${slug}\` ` +
    `again: it finishes what is left, the filing of the plan included.\n`
  );
}

// 🟢 the clean-land banner (exit 0). A teardown that left residue is STILL safe to
// close — the land is on origin/master; the leftover (a residual worktree dir, an
// un-deleted branch, a flaky claim-release) is best-effort hand-cleanup, not a reason
// to keep the session open — but say so. hhmm = local HH:MM at emit time. The note is
// kept generic because teardownErrors covers several step kinds, not only dir removal.
export function safeToCloseBanner(state = {}, hhmm = '') {
  const residue =
    state.teardownErrors && state.teardownErrors.length
      ? ' — teardown incomplete, see notes above'
      : '';
  return `🟢 Safe to close${residue}${hhmm ? ` · ${hhmm}` : ''}`;
}

// 🔴 the paused/seam banner. The reason alone is the signal (operator directive
// 2026-06-16); the queue position rides in for QUEUE_WAIT via seamShortReason.
export function doNotCloseBanner(code, state = {}, hhmm = '') {
  return `${code === SEAM.QUEUE_AT_HEAD ? '🟢' : '🔴'} ${seamShortReason(code, state)}${hhmm ? ` · ${hhmm}` : ''}`;
}

// The follow-up lines of the land report, shared with the --finish-close-out report (plan 8299).
function followUpReportLines(s) {
  const lines = [];
  // plan 1419: every mint rests in pending-approval/ now, so name the resting folder
  // on each minted-plan line rather than leaving the operator to assume ready/.
  lines.push(
    `New plans opened: ${
      s.newPlans && s.newPlans.length
        ? s.newPlans.map((p) => `${p} (pending-approval/)`).join(', ')
        : 'none'
    }`,
  );
  // plan 1419: the `(ready)` bullet flag is retired — it no longer branches the mint
  // destination, but a legacy author still writing it deserves a heads-up rather than
  // a silent no-op, so name each title that carried the token.
  if (s.legacyReadyMints && s.legacyReadyMints.length) {
    lines.push(
      `(ready) is retired — stub rests in pending-approval/: ${s.legacyReadyMints.join(', ')}`,
    );
  }
  // plan 406: a carry-forward `→ open new plan` bullet that FAILED to mint must be
  // surfaced, not swallowed — otherwise a flaky claim/move-plan re-introduces the
  // exact silent-drop this minting set out to fix. Name the bullet + error so the
  // operator can mint it by hand from the (still-intact) handoff entry.
  if (s.mintErrors && s.mintErrors.length) {
    lines.push(`Carry-forward mint FAILED (open these by hand from the handoff entry):`);
    for (const e of s.mintErrors) lines.push(`  - ${e}`);
  }
  // plan 6574: follow-ups nobody owns, plan-body mint bullets the session entry overrode, and a
  // failed plan-body read. Each line exists only when its state field is set.
  if (s.unownedFollowUps) {
    const u = s.unownedFollowUps;
    const outside = u.sessionOutside || [];
    const total =
      (u.sessionItems || 0) + outside.length + (u.bodySection || 0) + (u.bodyOtherHeadings || 0);
    lines.push(
      `Follow-ups with no owner (printed above, not filed): ${total} (session entry items: ${u.sessionItems || 0}; session entry lines outside its lists: ${outside.length}; plan body Carry-forward: ${u.bodySection || 0}; plan body other headings: ${u.bodyOtherHeadings || 0})`,
    );
    // plan 8299: nobody reads the warnings above in an unattended land, so print their text.
    for (const t of outside) lines.push(`  - ${t}`);
  }
  if (s.carryForwardsSkipped && s.carryForwardsSkipped.length) {
    lines.push(
      `Follow-ups already filed by an earlier close-out: ${s.carryForwardsSkipped.join('; ')}`,
    );
  }
  if (s.bodyMintsSkipped) {
    lines.push(
      `Plan-body mint bullets not minted (the session entry governs): ${s.bodyMintsSkipped}`,
    );
  }
  if (s.bodyFollowUpsUnread) {
    lines.push(`Plan-body follow-ups NOT read (read failed): ${s.bodyFollowUpsUnread}`);
  }
  return lines;
}

// ── Report (the SKILL.md step-12 block + a Lane line) ─────────────────
/** @param {object} s rolled-up run state */
export function formatReport(s) {
  const m = s.memory || { moved: 0, dup: 0, diverged: 0 };
  const lines = [
    `Closed from host: ${s.host}`,
    `Merged: ${s.branch} → master at ${s.mergeSha}`,
    `Lane: ${s.lane === 'seed' ? 'seed (LANDING mutex)' : 'free (no LANDING mutex)'}`,
    `Live: ${s.deployStatus ?? 'skipped'}`,
  ];
  // plan 1364 Ship 3: a batch land archives N members in one close-out, not one plan — report
  // each member's disposition (archived / already-archived / reparked-skipped) instead of the
  // single-plan `Plan archived: <base> → archive/` line. The single-plan branch below is
  // BYTE-FOR-BYTE the original line — batch reporting is a purely additive alternative.
  if (s.batch) {
    const members = (s.batch.manifest && s.batch.manifest.members) || [];
    const disp = (s.batch.dispositions || []).map((d) => `${d.id}:${d.disposition}`).join(', ');
    lines.push(`Batch ${s.slug}: ${members.length} member(s) — ${disp || 'none'}`);
  } else if (s.heartbeatReparked) {
    // plan 1329: a heartbeat plan is re-filed to waiting-date/ for its next run, NOT archived —
    // report it as such so the operator's post-land skim isn't misled into a false "archived".
    lines.push(`Plan re-filed (heartbeat): ${s.heartbeatReparked} → waiting-date/`);
  } else if (s.mailCloseoutRefiled) {
    // plan 8131: a delivered mail-request plan stays open after merge — not archived.
    lines.push(
      `Plan re-filed to ready/ for the mail-request close-out: ${s.mailCloseoutRefiled} ` +
        '(phase mail-closeout; continue with the project mail close-out command)',
    );
  } else if (s.planArchived == null) {
    // plan 6871: a close-out that moved no plan file (e.g. its receipt was already recorded)
    // must not read as an archive, and must not send a finished non-recurring plan to waiting-date.
    lines.push(
      'Plan: this close-out moved no plan file (its receipt may already be recorded). Only if this is a recurring (heartbeat) plan left in in-progress/: re-file it by hand (edit-plan for the Trip-date, then move-plan <id> waiting-date).',
    );
  } else {
    lines.push(`Plan archived: ${s.planArchived} → archive/`);
  }
  if (s.promoted && s.promoted.length) {
    lines.push(`Promoted from waiting-blocked/: ${s.promoted.join(', ')}`);
  }
  // plan 3975: an unblocked plan (every named plan-blocker archived-and-shipped) never
  // sleeps back in waiting-blocked/ any more — it lands in ready/ (the block above),
  // pending-approval/ (not yet specced), or waiting-operator/ (specced but a ready/
  // gate failed). These two headings replace the three retired park-advisory state
  // keys this plan removed, which only ever reported a plan left parked where it
  // already was.
  if (s.promotedToPending && s.promotedToPending.length) {
    lines.push(
      `Unblocked → pending-approval/ (not yet specced; awaiting a spec-pass): ` +
        `${s.promotedToPending.join(', ')}`,
    );
  }
  if (s.promotedToOperator && s.promotedToOperator.length) {
    lines.push(
      `Unblocked → waiting-operator/ (specced, but a ready/ gate failed): ` +
        `${s.promotedToOperator.join(', ')}`,
    );
  }
  // plan 5897 (c): a waiting-blocked/ candidate the promotion pass could not read was NOT routed.
  if (s.unreadableBlocked && s.unreadableBlocked.length) {
    lines.push(
      `Unreadable waiting-blocked/ candidates (NOT routed this land): ` +
        `${s.unreadableBlocked.join(', ')}`,
    );
  }
  lines.push(...followUpReportLines(s));
  lines.push(`Killed: ${s.killed || 0} processes`);
  lines.push(
    `Memory reclaimed: ${m.moved} moved, ${m.dup} dup deleted, ${m.diverged} diverged left for review`,
  );
  // Honest teardown line (plan 338): teardown is best-effort, so never claim a
  // clean removal when tryStep recorded failures. On Windows a locked / long-path
  // node_modules can survive both `git worktree remove --force` and rmdir, leaving
  // the dir + local branch behind — say so, and name what to clean up by hand.
  if (s.teardownErrors && s.teardownErrors.length) {
    lines.push(`Teardown INCOMPLETE (best-effort) — clean up by hand:`);
    for (const e of s.teardownErrors) lines.push(`  - ${e}`);
    if (s.wtPath) lines.push(`  Residual worktree dir: ${s.wtPath}`);
  } else {
    lines.push(`Removed: worktree dir, local branch, remote branch`);
  }
  lines.push(`/state delta: active-worktree row for ${s.slug} removed`);
  // plan 692: the 🟢 close-safety banner is the LAST line — the operator's
  // "this session is done, nothing left to do" verdict (s.bannerTime = local HH:MM).
  lines.push(safeToCloseBanner(s, s.bannerTime));
  return lines.join('\n');
}

// ── Worktree resolution (plan 355) ───────────────────────────────────
// Parse `git worktree list --porcelain` and find the worktree for `slug`.
// Resolve by BRANCH NAME first (refs/heads/worktree-<slug>), so a hobby-root
// sibling like ../vetapp-land351 — whose PATH does NOT end in /<slug> — is still
// found and torn down. Fall back to the legacy path-ends-with-/<slug> match for
// the canonical .claude/worktrees/<slug> location and any detached/odd cases.
// Returns { wtPath, branch } or null (the caller throws a friendly error).
/**
 * @param {string} porcelain  output of `git worktree list --porcelain`
 * @param {string} slug       plan slug (branch is `worktree-<slug>`)
 */
// plan 2654 review [14]: both this and detachedWorktreeCandidate are called on the SAME porcelain
// text on the detached path, so accept already-parsed entries and parse at most once per caller.
function asEntries(porcelainOrEntries) {
  return Array.isArray(porcelainOrEntries)
    ? porcelainOrEntries
    : parseWorktreePorcelain(porcelainOrEntries);
}

export function resolveWorktreeFromPorcelain(porcelain, slug) {
  const entries = asEntries(porcelain);
  // 1. branch name match — location-independent (handles hobby-root siblings)
  for (const { path, branch, head } of entries) {
    if (path && branch === `worktree-${slug}`) {
      return { wtPath: path, branch, detached: false, head: head ?? null };
    }
  }
  // 2. legacy fallback — path ends with /<slug>
  // plan 2654: `detached` is now CARRIED OUT of here rather than dropped. parseWorktreePorcelain
  // has always parsed it; this function used to discard it, so a detached worktree came back as
  // `{ branch: null }` and every caller proceeded as if it had a branch.
  for (const { path, branch, head, detached } of entries) {
    if (path && path.replace(/\\/g, '/').endsWith(`/${slug}`)) {
      return { wtPath: path, branch, detached: Boolean(detached), head: head ?? null };
    }
  }
  return null;
}

// plan 2654: find a DETACHED worktree that PLAUSIBLY belongs to `slug`, for the diagnostic ONLY.
//
// Why a separate, looser matcher is needed: neither resolution key above can find a detached
// worktree whose slug is long. Key 1 needs `branch === worktree-<slug>`, and a detached entry has
// no branch line at all; key 2 needs the dir to end in `/<slug>`, but cut-worktree TRUNCATES the
// dir basename to 40 chars (plan 909 MAX_PATH headroom) for exactly the slugs long enough to be
// truncated. So for any slug >40 chars, a detached worktree resolves to NOTHING and the spine
// died on the bare `not found in git worktree list` — the observed plan-2644 wedge, where the
// worktree was sitting right there, just unattached.
//
// The truncation relation is `basename === slug.slice(0, 40)` (plus a trailing-separator trim), so
// an EXACT basename match and a strict-PREFIX match are the two shapes to accept. That is LOOSER
// than resolution uses (two slugs sharing a 40-char prefix both match), which is why this is wired
// only into the error message and never into a resolved return value.
//
// plan 2654 review [7] + [12]: the min-length rule applies ONLY to the strict-prefix arm. Applying
// it to every match silently defeated the whole diagnostic for genuinely short slugs (a 5-char slug
// whose dir is not truncated at all), which is the opposite of the intent — an EXACT basename match
// is unambiguous at any length and needs no floor. That also makes the equality test load-bearing
// rather than the redundant `slug === basename ||` it was (a string always starts with itself).
const MIN_DETACHED_PREFIX = 8;
// plan 2654 review [3]: return ALL matches, not the first in porcelain order. Naming one arbitrary
// worktree in operator-facing recovery text is worse than naming none: the operator runs the
// printed `git -C <path> checkout …` against an UNRELATED plan's worktree and corrupts it. The
// caller renders every match when there is more than one and asks the operator to pick.
export function detachedWorktreeCandidates(porcelainOrEntries, slug) {
  const out = [];
  for (const { path, head, detached } of asEntries(porcelainOrEntries)) {
    if (!path || !detached) continue;
    const basename = path.replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop() || '';
    if (!basename) continue;
    const exact = basename === slug;
    const prefix = !exact && slug.startsWith(basename) && basename.length >= MIN_DETACHED_PREFIX;
    if (exact || prefix) out.push({ wtPath: path, head: head ?? null, exact });
  }
  // An exact match is strictly stronger evidence than a truncation-prefix guess; when both kinds
  // are present the exact one is the answer and the prefix guesses are noise.
  const exacts = out.filter((c) => c.exact);
  return exacts.length > 0 ? exacts : out;
}

// Single-candidate convenience: the unambiguous case, or null when there is no match OR the match
// is ambiguous (callers that must not name a path use this and fall back to the plural form).
export function detachedWorktreeCandidate(porcelainOrEntries, slug) {
  const all = detachedWorktreeCandidates(porcelainOrEntries, slug);
  return all.length === 1 ? all[0] : null;
}

// plan 2654 review [10]: the WHY clause and the RECOVERY clause are shared by every
// attachment refusal below, so they live here exactly once. They were duplicated (near-identically,
// which is worse than exactly) across the resolve-time message and the seam message, and any future
// edit would have drifted one from the other.
function cwdScopedWhy(branch) {
  return (
    `Every rebase/merge the spine runs is cwd-scoped and moves whatever HEAD is, so on an ` +
    `unattached tree it advances the wrong commit while refs/heads/${branch} stays put, and the ` +
    `force-with-lease push then republishes that stale unchanged branch ref (plan 2654).`
  );
}
function reattachRecovery(wtPath, branch) {
  return (
    `\`git -C "${wtPath}" status\` to confirm the tree is clean, then ` +
    `\`git -C "${wtPath}" checkout ${branch}\``
  );
}
const strandedAt = (head) => (head ? ` (stranded at ${String(head).slice(0, 9)})` : '');

// plan 2654: the one detached-worktree diagnostic, for the RESOLVE-time refusal. Pure so it is
// testable without a real repo. Shape follows the house convention (what/why — what it means for
// state — how to fix).
export function detachedWorktreeMessage({ slug, wtPath, head }) {
  const branch = `worktree-${slug}`;
  return (
    `worktree for slug "${slug}" is on a DETACHED HEAD${strandedAt(head)}, not on branch ` +
    `"${branch}" — refusing to act on it. ${cwdScopedWhy(branch)} ` +
    `Recover: ${reattachRecovery(wtPath, branch)}, then re-invoke done-worktree.`
  );
}

// plan 2654 review [3]: the AMBIGUOUS variant. More than one detached worktree prefix-matches this
// slug, so naming one would send the operator to fix the wrong plan's tree. List them all and let
// them choose; the refusal itself is identical either way.
export function ambiguousDetachedWorktreeMessage({ slug, candidates }) {
  const branch = `worktree-${slug}`;
  const list = candidates.map((c) => `"${c.wtPath}"${strandedAt(c.head)}`).join(', ');
  return (
    `worktree for slug "${slug}" is not attached to "${branch}", and ${candidates.length} ` +
    `DETACHED worktrees match its truncated directory prefix — refusing to act, and deliberately ` +
    `NOT guessing which one is yours. ${cwdScopedWhy(branch)} Candidates: ${list}. Identify the ` +
    `right one (\`git -C "<path>" log --oneline -1\`), re-attach it with ` +
    `\`git -C "<path>" checkout ${branch}\`, then re-invoke done-worktree.`
  );
}

// plan 2654: the ONE attachment seam. Returns null when HEAD is attached to exactly
// `refs/heads/<branch>`, else a { code, message } the caller refuses on. `action` names what is
// being refused so one function serves both the prep and the head-time land (review [1]).
//
// A single `git symbolic-ref -q HEAD` comparison covers BOTH failure shapes at once: detached
// (rc=1 ⇒ headRef null) and attached-to-the-wrong-branch. It also implies the sha check the plan
// asked for — if HEAD symbolically IS refs/heads/<branch>, then `rev-parse HEAD` and
// `rev-parse refs/heads/<branch>` cannot differ, so no second comparison is needed.
export function worktreeAttachmentSeam({ headRef, branch, slug, wtPath, action = 'prep' }) {
  if (headRef === `refs/heads/${branch}`) return null;
  const what =
    headRef === null
      ? 'a DETACHED HEAD'
      : `branch "${String(headRef).replace(/^refs\/heads\//, '')}"`;
  const consequence =
    action === 'land'
      ? `A rebase here would advance ${what} while refs/heads/${branch} stayed put, and the ` +
        `force-push would republish the STALE branch tip — so the land would merge a tree that ` +
        `is not what this branch's recorded review covers. This is the land, not a speculative ` +
        `prep: it publishes, so it refuses instead of guessing.`
      : `A rebase here would advance ${what} while refs/heads/${branch} stayed put, and the ` +
        `land-prep marker would then stamp that wrong tip as "branch" — a land could merge ` +
        `without the commits a sha-pinned review marker says it reviewed. A prep is speculative, ` +
        `so aborting costs nothing.`;
  const tail =
    action === 'land'
      ? `; then re-invoke done-worktree.`
      : `; the next keep-hot poll preps it normally.`;
  return {
    code: headRef === null ? 'DETACHED' : 'WRONG_BRANCH',
    message:
      `done-worktree ${action === 'land' ? '(land)' : '--prep'}: ${slug}'s worktree is on ` +
      `${what}, not "${branch}" — REFUSING without moving HEAD or stamping anything. ` +
      `${consequence} Recover: ${reattachRecovery(wtPath, branch)}${tail}`,
  };
}

// plan 985: cut-worktree (plan 958) stamps an untracked `.owner` marker at the worktree
// root for the worktree-owner-guard hook. The main repo's `.claude/worktrees/` gitignore
// does NOT cover it from INSIDE the linked worktree (ignore patterns match relative to the
// worktree root, where `.owner` sits at the top level), so `git -C <wtPath> status
// --porcelain` reports a lone `?? .owner` and the preflight clean-check would PREFLIGHT_FAIL
// EVERY cut-worktree land. cut-worktree now also adds `.owner` to the worktree's exclude, so
// new worktrees are clean — but worktrees created before that fix won't be, hence this
// backstop: drop exactly the `?? .owner` line from the porcelain dirty list. ANY other
// untracked or modified path still remains (real uncommitted work must still block the land).
// Returns the meaningful porcelain lines (empty array ⇒ worktree is clean).
export function filterPreflightDirty(porcelain) {
  return (porcelain || '')
    .split('\n')
    .map((l) => l.replace(/\r$/, ''))
    .filter((l) => l.trim() && l.trim() !== '?? .owner');
}

// ── plan 2697: run the land spine from MAIN, never a worktree's stale copy ───────────
// THE BUG THIS FIXES. `node scripts/done-worktree.mjs <slug>` is normally self-invoked from
// inside `.claude/worktrees/<slug>` (pickup-plan step 7 cd's the session there), so Node loads
// the spine from THAT checkout — whatever commit the branch happened to be cut from. main()
// then `process.chdir(MAIN)`, which correctly routes every CHILD `scripts/…` spawn at MAIN's
// copy, but the already-loaded parent keeps running the worktree's version for the whole land.
//
// Consequence: a safety fix to the spine stays INERT until every in-flight worktree
// independently rebases past it. That is exactly how plan 2401's store-tear fix could be landed,
// verified, and still recur — the 2026-08-01T12:58:16Z tear came from plan 320's worktree, cut
// 2026-08-01T10:35:51Z, 47 minutes BEFORE the fix merged at 11:22:31Z (plan 2697's evidence
// pass). At that moment NINE live worktrees still carried the pre-fix spine.
//
// So: re-exec MAIN's copy whenever the running spine differs from it. Deliberately content-keyed,
// not mtime/commit-keyed: identical bytes need no re-exec, and byte equality is the exact property
// that matters here.
//
// "DIFFERS" IS THE RULE, NOT "MAIN IS NEWER" — and that is deliberate (gpt-review 868bee). The
// two copies are not symmetric: MAIN sits on `master`, which this repo only ever FAST-FORWARDS to
// origin/master, so MAIN's spine is by construction LANDED code. A worktree's copy is whatever
// its branch carries, which may include the branch's own unlanded edits to the spine itself. For
// an operation as shared as a land, "run the landed spine, not an in-flight one" is the property
// worth having, and it is strictly stronger than a freshness comparison could be. The one case
// where a plan legitimately needs its OWN spine logic — `--prep`, which stamps a gate-pass marker
// the queue head trusts — is excluded at the call site rather than weakened here.
export const SPINE_REEXEC_ENV = 'DONE_WORKTREE_SPINE_REEXEC';

/** Windows path compare: `/` and `\` are the same separator and the drive letter's case is not
 * meaningful, so normalise both before comparing. POSIX compares verbatim. */
export function samePathForPlatform(a, b, platform = process.platform) {
  if (!a || !b) return false;
  const norm = (p) => {
    // Separator folding is win32-ONLY: on POSIX a backslash is a legal filename character, so
    // rewriting it there would make `/a/b\c` and `/a/b/c` compare equal — two different files
    // (gpt-review bdc385).
    const s = platform === 'win32' ? String(p).split('\\').join('/').toLowerCase() : String(p);
    return s.replace(/\/+$/, '');
  };
  return norm(a) === norm(b);
}

/**
 * Decide whether this process should hand the land over to MAIN's copy of the spine.
 *
 * Every "don't" case is a deliberate no-op rather than a refusal: this guard must never be able
 * to BLOCK a land — the worst it may do is let a land run the copy it would have run anyway.
 *
 * @param {object} o
 * @param {string} o.runningFile absolute path of the spine file this process loaded
 * @param {string} o.mainFile absolute path of `<MAIN>/scripts/done-worktree.mjs`
 * @param {string|null} o.runningSha content hash of runningFile (null = unreadable)
 * @param {string|null} o.mainSha content hash of mainFile (null = missing/unreadable)
 * @param {boolean} o.alreadyReexeced the re-exec env latch is set (we ARE the child)
 * @param {NodeJS.Platform} [o.platform]
 * @returns {{reexec: boolean, reason: string}}
 */
export function spineReexecDecision({
  runningFile,
  mainFile,
  runningSha,
  mainSha,
  alreadyReexeced,
  platform = process.platform,
}) {
  if (alreadyReexeced) return { reexec: false, reason: 'already re-execed once (latch set)' };
  if (samePathForPlatform(runningFile, mainFile, platform))
    return { reexec: false, reason: "already running MAIN's copy" };
  if (!mainSha) return { reexec: false, reason: 'MAIN copy missing or unreadable' };
  // An unreadable RUNNING closure is the one "unknown" that must resolve toward the handoff, not
  // away from it: we cannot show this process is current, and MAIN's copy is landed code by
  // construction. Skipping here would fail OPEN into the stale-spine execution this guard exists
  // to prevent (gpt-review round 2).
  if (!runningSha)
    return { reexec: true, reason: "running spine unreadable, deferring to MAIN's landed copy" };
  if (runningSha === mainSha) return { reexec: false, reason: "byte-identical to MAIN's copy" };
  return {
    reexec: true,
    reason:
      `spine copy differs from MAIN's (${runningSha.slice(0, 12)} vs ` +
      `${mainSha.slice(0, 12)}). Running MAIN's, so land-spine fixes take effect immediately ` +
      `instead of waiting for this worktree to rebase (plan 2697).`,
  };
}

// ── plan 3375: resumable close-out ───────────────────────────────────────────────────────
// A cloud land is killed by the platform 75–100 s into a FOREGROUND `done-worktree <slug>`
// call (measured 4-for-4 over 11 hours, 2026-08-21/22). The MERGE half always completed —
// every one of those four plans is archived on origin/master — but the CLOSE-OUT TAIL did
// not, leaving orphan `worktree-*` branches on origin and a plan that reads mid-flight.
//
// The spine has ALWAYS been idempotent on re-invoke (isBranchAlreadyLanded → skip every
// pre-merge gate → closeOut + teardown). What it could NOT survive is the death of the
// SESSION: a fresh session has a fresh clone, no plan worktree, and no in-memory state, and
// `done-worktree <slug>` wants a worktree to stand in. So the missing piece is an entry
// point that reads WHERE the dead land stopped purely from ORIGIN state and finishes each
// remaining step idempotently — which is what `--finish-close-out` is.
//
// This half is the PURE decision layer: what can be proven, what is refused, and what is
// left to do. Every fact it consumes is gathered by gatherCloseOutFacts (done-worktree.mjs);
// nothing here touches git, so all four kill boundaries are directly testable.

// The residues a dead close-out can leave, in the order --finish-close-out clears them. The
// order is the spine's own close-out order for the first three; the last three are teardown,
// where it deliberately does NOT mirror teardown()'s internal sequence (which removes the
// worktree dir at step 3 and deletes the branch at step 4). A resume seam that assumed ANY
// ordering would mis-handle a kill landing between two steps it thinks are adjacent, so each
// residue is detected and cleared INDEPENDENTLY — strictly more robust than replaying a
// sequence, and the reason the four acceptance boundaries all converge.
export const CLOSE_OUT_RESIDUE_ORDER = [
  'archive', // plan file still in a live status folder at origin/master (+ its board row)
  'queue', // the plan-504 FIFO landing-queue entry still holds a slot
  'claim', // refs/claims/<id> still held on origin
  'branch-remote', // origin still carries worktree-<slug>
  'branch-local', // this checkout still carries the local branch ref
  'worktree-dir', // .claude/worktrees/<dir> still on disk
];

// Named refusal reasons — fail-closed against tearing down a land that is NOT provably done.
export const FINISH_REFUSAL = {
  BATCH_SLUG: 'batch-slug-unsupported',
  NO_PLAN_ID: 'no-plan-id',
  PLAN_NOT_FOUND: 'plan-not-found-at-origin',
  SLUG_MISMATCH: 'slug-does-not-match-plan-file',
  ORIGIN_UNREADABLE: 'origin-unreadable',
  BRANCH_NOT_MERGED: 'branch-not-merged',
  UNPROVEN: 'land-unproven',
};

/**
 * Decide what a killed close-out still owes, from origin-only facts.
 *
 * The proof obligation is the whole safety story: this seam DELETES branches and RELEASES a
 * claim, so it must never run against a land that did not actually merge. Two independent
 * provers, either of which is sufficient:
 *
 *   - `branch-merged` — `origin/worktree-<slug>` exists AND is an ancestor of origin/master.
 *     Covers a kill BEFORE the archive commit, when the plan still reads in-progress/.
 *   - `plan-archived` — the plan file sits under `docs/superpowers/plans/archive/` at
 *     origin/master. Covers a kill AFTER the branch was already deleted, when the first
 *     prover has nothing left to look at. The archive commit is pushed only after the merge
 *     reached origin, so an archived plan is itself proof the merge landed.
 *
 * Everything else refuses by NAME. In particular a branch that is present on origin but NOT
 * an ancestor of master is refused outright rather than "unproven": that is the shape of a
 * LIVE land (or a diverged branch), and tearing it down would destroy work — so it is a
 * distinct, louder refusal than the merely-unprovable case.
 *
 * A heartbeat plan (frontmatter `heartbeat: <days>`) re-files to waiting-date/ rather than
 * archiving, so `waiting-date/` is ITS terminal folder and the plan-file prover reads it as
 * such — but only for a plan whose frontmatter actually says so (`planHeartbeat`), never for
 * an ordinary plan merely parked there.
 *
 * @param {object} facts see gatherCloseOutFacts
 * @returns {{proven: boolean, landedVia: string|null, refusal: string|null,
 *            refusalReason: string|null, residues: string[], alreadyClosed: boolean}}
 */
export function planFinishCloseOut(facts) {
  const f = facts || {};
  const slug = f.slug || '<slug>';
  const refuse = (refusal, refusalReason) => ({
    proven: false,
    landedVia: null,
    refusal,
    refusalReason,
    residues: [],
    alreadyClosed: false,
  });

  // A batch train's slug owns N member plans and N claim refs; its close-out is closeOutBatch,
  // not closeOutSingle, and this single-plan seam does not drive it. Plan 5741 task 4: the bare
  // re-invoke DOES recover a batch now — it reads the members off their released claims and
  // re-runs the idempotent close-out — so this refusal only routes there.
  if (f.isBatch) {
    return refuse(
      FINISH_REFUSAL.BATCH_SLUG,
      `"${slug}" is a BATCH slug — its close-out spans N member plans and N claim refs, which ` +
        `this single-plan seam does not drive. Recover a batch land with a bare re-invoke of ` +
        `done-worktree.mjs ${slug}: it reads the members off their claims (released ones ` +
        `included) and re-runs the idempotent batch close-out, or follow the per-member ` +
        `checklist in docs/coord/land-spine.md § Landing recovery under contention.`,
    );
  }
  if (!f.planId) {
    return refuse(
      FINISH_REFUSAL.NO_PLAN_ID,
      `cannot derive a numeric plan id from slug "${slug}" — this seam resolves the plan ` +
        `file, the claim ref and the archive proof by id, so an ad-hoc (non-plan) slug has ` +
        `no bookkeeping for it to finish. Tear such a worktree down by hand.`,
    );
  }
  // "Fetch before judging" (CLAUDE.md) is a PROOF obligation here, not a nicety: every judgment
  // below reads origin/master, and a fresh clone's remote-tracking refs are exactly as stale as
  // the last fetch left them. A failed fetch, or a remote-branch probe that could not answer, is
  // therefore refused rather than silently downgraded to "no branch" — a false "branch absent"
  // is what would let this seam report a land fully closed out while `worktree-<slug>` is still
  // sitting on origin, which is the residue the whole plan exists to remove (gpt-review).
  if (f.fetchOk === false) {
    return refuse(
      FINISH_REFUSAL.ORIGIN_UNREADABLE,
      `could not fetch origin/master — every proof this seam needs is read from origin, and ` +
        `judging "${slug}" off possibly-stale remote-tracking refs could report a land closed ` +
        `out while its branch is still on origin. Fix connectivity and re-invoke.`,
    );
  }
  if (f.branchOnOrigin == null || (f.branchOnOrigin === true && f.branchMerged == null)) {
    return refuse(
      FINISH_REFUSAL.ORIGIN_UNREADABLE,
      `could not determine whether origin carries ${f.branch || `worktree-${slug}`}` +
        `${f.branchOnOrigin === true ? ' whether its tip is an ancestor of origin/master' : ''} ` +
        `— the probe failed rather than answering. Unknown is never treated as absent or as ` +
        `merged; fix the origin read and re-invoke.`,
    );
  }
  // The plan file is the seam's anchor on BOTH provers (it carries the archive proof, and it
  // is what the archive residue moves). Not finding it at origin/master at all means we are
  // reasoning about a repo state we do not understand — never guess.
  if (!f.planFolder) {
    return refuse(
      FINISH_REFUSAL.PLAN_NOT_FOUND,
      `no plan file for id ${f.planId} anywhere under docs/superpowers/plans/ at ` +
        `origin/master. Locate the plan file before finishing this land's close-out.`,
    );
  }
  // The plan file is resolved by NUMERIC ID, which a mistyped or truncated slug still hits — and
  // this seam then releases that OTHER plan's claim ref. Require the resolved file to actually be
  // this slug's before anything mutates (gpt-review).
  if (f.planBasenameMatchesSlug !== true) {
    return refuse(
      FINISH_REFUSAL.SLUG_MISMATCH,
      `plan id ${f.planId} at origin/master resolves to "${f.planBasename || '(unknown)'}", ` +
        `which is not slug "${slug}". A truncated or mistyped slug shares the leading id with a ` +
        `DIFFERENT plan, and acting on it would release that plan's claim — refusing. An ` +
        `UNPROVEN match (the plan path could not be recovered at all) refuses the same way: an ` +
        `identity check that fails open is not a check. Pass the exact slug (the ` +
        `worktree-<slug> branch name without its prefix).`,
    );
  }
  if (f.branchOnOrigin && f.branchMerged === false) {
    return refuse(
      FINISH_REFUSAL.BRANCH_NOT_MERGED,
      `origin still carries ${f.branch || `worktree-${slug}`} and its tip is NOT an ancestor ` +
        `of origin/master — this land's merge has NOT reached master (or the branch diverged ` +
        `after it did). That is the shape of a LIVE or unfinished land, so nothing is torn ` +
        `down here. Land it normally with done-worktree.mjs ${slug}.`,
    );
  }

  // Where a COMPLETED close-out leaves this plan's file. A heartbeat plan (frontmatter
  // `heartbeat: <days>`) never archives — running it IS the deliverable — so closeOutSingle
  // re-files it to waiting-date/ instead (plan 1329). Without this the resume seam would see a
  // successfully re-filed heartbeat as "still owes the archive step" forever, re-enter the
  // close-out on every pass and never converge, reporting exit 1 on a land it had just finished
  // correctly (gpt-review).
  // plan 8131: a mail-request plan (`planMailCloseout`: it carries `mailRequests:` or is already in
  // the mail-closeout phase) re-files to ready/. A plan merely sitting in ready/ proves nothing,
  // so the plan-file prover also needs the close-out's own merge receipt (`planMergeReceipt`).
  const terminalFolder = f.planHeartbeat
    ? 'waiting-date'
    : f.planMailCloseout
      ? 'ready'
      : 'archive';
  const terminalReached =
    f.planFolder === terminalFolder && (!f.planMailCloseout || f.planMergeReceipt === true);
  const landedVia =
    f.branchOnOrigin === true && f.branchMerged === true
      ? 'branch-merged'
      : // The plan-file prover requires the branch's absence from origin to be PROVEN, not merely
        // unanswered: an archived plan alone does not distinguish "landed, branch torn down" from
        // "archived by a supersession move-plan that never landed anything". Pairing it with a
        // proven-absent branch is what makes it evidence about THIS land (gpt-review).
        f.branchOnOrigin === false && terminalReached
        ? 'plan-archived'
        : null;
  if (!landedVia) {
    return refuse(
      FINISH_REFUSAL.UNPROVEN,
      `cannot prove this land completed: origin carries no ${f.branch || `worktree-${slug}`} ` +
        `to test against origin/master, and plan ${f.planId} sits in ` +
        `docs/superpowers/plans/${f.planFolder}/ rather than archive/. Neither prover holds, ` +
        `so the close-out is not resumed (fail-closed — this seam deletes branches and ` +
        `releases a claim, and must never do so against a land that never merged).`,
    );
  }

  // Residues. `!== false` rather than `=== true` on the bookkeeping axes: an UNKNOWN fact
  // (the gatherer could not read the board or the queue doc) must resolve toward attempting
  // the clear, never toward "already clean" — each of those clears is itself idempotent and
  // exit-0 on a no-op, so attempting one costs nothing while skipping one strands a slot.
  const residues = [];
  if (!terminalReached || f.boardRow !== false) residues.push('archive');
  if (f.queueEntry !== false) residues.push('queue');
  if (f.claimOnOrigin !== false) residues.push('claim');
  if (f.branchOnOrigin === true) residues.push('branch-remote');
  if (f.branchLocal !== false) residues.push('branch-local');
  if (f.worktreeDirPresent !== false) residues.push('worktree-dir');

  return {
    proven: true,
    landedVia,
    refusal: null,
    refusalReason: null,
    residues,
    alreadyClosed: residues.length === 0,
  };
}

/**
 * One-line-per-residue operator report. Pure so the exact wording is asserted in tests
 * rather than eyeballed in a transcript.
 */
export function formatFinishCloseOutReport(slug, plan, outcomes = {}, state = null) {
  if (!plan.proven)
    return `done-worktree: REFUSED --finish-close-out for "${slug}" — ${plan.refusalReason}`;
  if (plan.alreadyClosed)
    return (
      `done-worktree: --finish-close-out "${slug}" — already fully closed out ` +
      `(landed proof: ${plan.landedVia}); nothing to do.`
    );
  const lines = [
    `done-worktree: --finish-close-out "${slug}" — landed proof: ${plan.landedVia}; ` +
      `${plan.residues.length} residue(s) to clear.`,
  ];
  for (const r of plan.residues) lines.push(`  ${r}: ${outcomes[r] || 'pending'}`);
  // plan 8299: a resumed close-out files follow-ups too, so it reports them like a land does.
  // Its first line always prints, so a lone "New plans opened: none" is nothing to say.
  if (state && plan.residues.includes('archive')) {
    const said = followUpReportLines(state);
    if (said.length > 1 || state.newPlans?.length) lines.push(...said);
  }
  return lines.join('\n');
}
