#!/usr/bin/env node
import { validationPlanIo } from './board-view.mjs';
import {
  planStoreWrite as coordWrite,
  readPlanSnapshotForWrite,
  resolvePlanBase,
  planStoreStatus,
  readPlanSnapshot,
  enablePlanStoreTimings,
  timedPhase,
} from './plan-store-ref.mjs';
// scripts/edit-plan.mjs  (plan 533, Task 1)
// ONE-command edit of a plan BODY on master ($MAIN), committed + pushed atomically
// via coordWrite — no cp-to-master relocate, no deferrable gap.
//
// Why this exists: the "commit coordination-doc edits immediately" discipline used
// to depend on the agent hand-running a multi-step ritual — edit on the worktree
// branch is blocked by the check-coordination-branch pre-commit guard, which FORCES
// a `cp`-relocate of the plan body into the shared main checkout, and that relocate
// has a deferrable gap. Session 450 (plan 527) deferred that commit ~15 min; a
// parallel session then swept this session's entry into ITS coord commit
// (non-deterministic attribution). Every OTHER coord ritual is already one atomic
// command (claim-plan / move-plan / board / index / record-review / done-worktree).
// Plan-body editing during execution was the one that wasn't — so it's now this.
//
// The rule it enforces: coordination docs (`plans/**`, the INDEX generated region,
// `handoff-board.md`, `handoff/**`) are edited ON MASTER and committed in the SAME
// breath — never on a worktree branch. You call this from inside your worktree and it
// lands on master. Since plan 5400 (Phase 2 step B) the edit is computed from the
// origin/master tip through a tree reader and published as ONE coordWrite commit — no
// checkout, no index, no coord lock — so foreign dirt on MAIN can't refuse it, no retry
// ever moves MAIN's HEAD, and a refusal leaves nothing on disk to roll back.
//
// Two edit modes (exactly one required):
//   --body <file>                replace the whole plan body with <file>'s content
//   --find <s> --replace <s>     single literal find→replace ([--all] for every hit)
//
// --find/--replace is idempotent against the publish retry: a lease rejection re-runs the
// computation on the NEW tip, re-applying against that fresh base, and no-ops once the find
// string is gone (an unchanged tree publishes nothing) — so it can never clobber a parallel
// session's edit; the worst case is a no-op "find string not found".
//
// --body is a FULL-FILE replace, which historically just rewrote the SAME fixed content on
// every publish retry regardless of what changed on master underneath — a stale-base
// lost-update (plan 1642, proven 2026-07-09 on plan 1635: a --body replace authored against
// an old base silently REVERTED a parallel session's spec-pass stamps, because coordWrite's
// freshen-and-retry re-applies identical content and wins the race by construction no matter
// what changed). --body now carries a stale-base guard: a base fingerprint — REQUIRED as
// --base-sha <blob-sha> (plan 3244; the caller-supplied sha of the blob they actually READ and
// authored --body's content from) — is compared against the tip's CURRENT blob on every
// publish attempt (not just the first). Plan 1642 review fix [A] originally let --base-sha be
// OMITTED and auto-captured the base from origin/master's CURRENT tip at INVOCATION time
// instead — but that base was captured seconds before the SAME-ref comparison it fed, so the
// two always matched trivially and the guard degenerated to a race check on the
// invocation→commit window: it caught nothing about whether the content --body was actually
// authored from was still current. Both measured incidents this guard exists to prevent (the
// 2026-08-12 plan-2339 sequential-edit content loss and the 2026-08-08 plan-2977 lane-move
// revert) happened WITH that auto-capture in place — plan 3244 retired it and made --base-sha
// mandatory instead (missingBaseShaRefusalMessage teaches the read-time-capture flow). A
// mismatch REFUSES loudly (staleBaseRefusalMessage, naming which frontmatter keys changed —
// stage/specReview called out as the worst-case clobber) instead of silently overwriting; the
// caller re-reads and re-authors, or switches to --find/--replace. Standalone from
// wiki-commit.mjs's plan-1622 guard for the identical class on wiki pages (car 2/plan 1641
// in the same batch train touched that file's guard
// functions): the two surfaces differ enough — wiki-commit batches N pages against a real
// git merge-base on a caller CHECKOUT with its own branch history; edit-plan edits exactly
// one plan body authored by an agent with no comparable git-history relationship to
// origin/master — to justify a separate, simpler implementation rather than forcing a
// shared abstraction onto a caller (mainDir, not a branched checkout) plan 1622 was never
// designed for.
//
// plan 3079: --body also carries a FRONTMATTER-DROP guard, orthogonal to the stale-base guard
// above (this one is a caller-authoring bug — an incoming --body file with no frontmatter
// fence — the stale-base guard covers a race instead). If the FRESH master content HAS a
// frontmatter fence and the incoming --body content has NONE, the write refuses loudly
// (frontmatterDropRefusalMessage, naming every key that would be lost) instead of silently
// de-stamping the plan (stage/execModel/specReview/cloudExec/evidence/summary/loop/priority —
// the exact 2026-08-09 incident this guard closes). `--allow-frontmatter-drop` is the explicit
// escape hatch when dropping the stamps is intentional.
//
// --body also refuses protected stamp/section loss, stage regression and archive targets.
// --allow-regress "<reason>" waives that check and records the reason in the commit subject.
//
// Usage:
//   node scripts/edit-plan.mjs <id|basename> --body .scratch/533-body.md --base-sha <sha>
//     [--allow-frontmatter-drop] [--allow-regress "<reason>"]
//   node scripts/edit-plan.mjs <id|basename> --find '- [ ] **T1**' --replace '- [x] **T1**'
//   node scripts/edit-plan.mjs <id|basename> --find OLD --replace NEW --all
//   [--message "<commit subject>"] [--dry] [--force] [--claimed-override "<reason>"]
//
// plan 3244: --base-sha is REQUIRED for --body (except under --dry, which skips the capture
// entirely — a --dry preview stays cheap and contention-free). Missing it exits 2 with
// missingBaseShaRefusalMessage, which is the SINGLE source for the read-time-capture
// procedure's wording — read it there rather than restating its steps here, since a second
// hand-kept copy is exactly what drifts out of sync with the message a caller actually reads.
//
// --force waives ONLY the plan-2378 axis-A refusal (adding a LIVE **Blocked-by:** line to
// a plan sitting in ready/ or in-progress/). The sanctioned alternative is almost always
// `node scripts/move-plan.mjs <id> waiting-blocked`, which files the plan where a live
// blocker belongs AND writes the header in the same commit. The stage/folder invariant is
// never waivable by --force.
//
// plan 2729: a plan whose refs/claims/<id> is held by ANOTHER session refuses to be
// edited (mirrors move-plan.mjs's plan-2082 claim-holder guard verbatim in predicate and
// failure handling — self-held and unheld proceed). The sanctioned ways through are
// sending the change to the executor (SendMessage/board), or `--claimed-override
// "<reason>"` — a REQUIRED reason, stamped into the coordWrite commit subject so an
// override always carries provenance. Deliberately NOT `--force` (unlike move-plan's bare
// override) — the operator wants a reason on record for this specific escape hatch.
//
// plan 5400 Phase 2 step B — the publish shape. The commit subject names the plan's basename,
// which is only known once the plan is resolved on the tip, so the write runs in two
// coordWrite passes over the same computation (move-plan's pattern):
//   1. a READ pass (one plan snapshot, never a publish — plan 5476 T1) resolves the plan(s)
//      and runs the once-per-invocation checks (claim guard, find presence, execModel), then
//      computes the full `{ path: content | null }` map for that tip;
//   2. the WRITE pass publishes that map. On the same tip it reuses pass 1's result; on a newer
//      tip (a sibling landed, or the lease was rejected) it recomputes the per-attempt part on
//      that tip — the stale-base guard, the regression checks, the write itself, the mirror, the
//      board gate — exactly what the old coordWrite retry re-ran.
// The plan path is PINNED by pass 1: a plan gone from that path on a newer tip refuses (a
// sibling moved or renamed it), never re-resolves under the same subject. A rename (the
// FABLE-/SOL- stamp) is a delete plus a create in the change map. Plan lists render on read.

import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { repoRootFrom, scriptsFileFrom } from './scripts-anchor.mjs';
import { resolveMain, GIT_MAXBUFFER, parseFlags } from './coord-git.mjs';
import { ioFromReader, overlayIo } from './tree-io.mjs';
import { resolvePlanRel, lsPlans, statusOf, describeClaimHolder } from './move-plan.mjs';
// plan 2729: the claimed-plan edit guard reads the claim through claim-plan's OWN
// planStatus (ref read + message parse + youAreHolder in one shared place) — the exact
// same source move-plan's claim-holder guard (plan 2082) reads, never a re-rolled copy.
import { planStatus } from './claim-plan.mjs';
import { assertBoardInvariants } from './board-write-gate.mjs';
import {
  ARCHIVE_FOLDER,
  stripFencedBlocks,
  SPEC_VERDICT_MARKER_RX,
  frontmatterEnd,
  claimedIdOfBasename,
  readFrontmatterScalar,
  WAITING_BLOCKED_FOLDER,
  readPriorityTier,
  readPriorityBy,
} from './build-index-lib.mjs';
// plan 3341: the shared execModel enum — imported, never re-declared, so this file's
// validation can never drift from the CLI stamping tool's own vocabulary (which is
// exactly what happened before this plan: edit-plan had ZERO references to it and
// could write any string via --body/--find-replace).
import { VALID_EXEC_MODELS } from './stamp-exec-model.mjs';
import { KNOWN_EXEC_LANES } from './exec-model-default-lib.mjs';
import { coordinationSessionId } from './coord-session-id.mjs';
import { parseBatchManifest, resolveManifestAtRef } from './batch-paths.mjs';
// plan 3973 review fix (finding a369c3): the ONE authority for a claim ref's name — never a
// hand-built `refs/claims/<id>` string (the retired namespace; claims are branch-shaped under
// refs/heads/coord/claims/ since plan 3756).
import { claimRef } from './coord-refs.mjs';
// plan 4324: the ONE writer-side authority for the blockedBy/blockedReason frontmatter mirror.
import {
  syncBlockedByMirror,
  stripBlockedByMirror,
  blockedByLines,
  blockedByNamesPlan,
  liveBlockedByLines,
  makePlanBasenameResolver,
} from './blocked-by-lib.mjs';
import { gitRepoIsolatedEnv } from './child-env.mjs';

// Arg surface (via the shared coord-git parseFlags, plan 1769 — the F1 semantics this file
// pioneered now live there): a value-flag consumes its next token unconditionally (so
// `--replace --dry` correctly yields replace='--dry'); a boolean sets true; an unknown
// flag is a loud error (catches `--mesage` typos the generic parseArgs silently dropped).
// DELIBERATE strictness change vs the pre-1769 loop: a single-dash token (`-dry`, a typo
// for `--dry`) now ALSO refuses loudly — the old parser silently discarded it as an extra
// positional, so a typo'd dry-run flag ran a REAL edit. Pinned by test.
const EDIT_STRICT = {
  usage: 'edit-plan <id|basename> (--body <file> | --find <s> --replace <s>) [flags]',
  exclusive: [['body', 'also']],
  domains: {
    'claimed-override': { pattern: /^(?!\s*$)(?!--)/ },
    'allow-regress': { pattern: /^(?!\s*$)(?!\s*--)/ },
    also: { pattern: /^(?!\s*$)(?!--)/ },
  },
};

export function parseEditArgs(argv) {
  const { positionals, flags } = parseFlags(argv, {
    label: 'edit-plan',
    strict: EDIT_STRICT,
    // `claimed-override` (plan 2729): the claim-holder guard's escape hatch — a REQUIRED
    // reason string, never a bare boolean, so it must be a value flag like --message.
    value: [
      'find',
      'replace',
      'body',
      'message',
      'base-sha',
      'claimed-override',
      'allow-regress',
      'also',
    ],
    // `force` (plan 2378): waives ONLY the axis-A live-Blocked-by write-time refusal.
    // `allow-frontmatter-drop` (plans 3079/5387 Design 3): when --body has no
    // frontmatter fence, waives the frontmatter-drop guard and the body-regression
    // check's dropped-key and stage findings.
    // Must be declared here — parseFlags is a strict allowlist, so an undeclared flag
    // errors rather than being silently ignored (the same pinning that stopped a typo'd
    // --dry from running a REAL edit).
    // `timings` (plan 5476 T0): per-phase milliseconds on stderr, same as PLAN_STORE_TIMINGS=1.
    boolean: ['all', 'dry', 'force', 'allow-frontmatter-drop', 'timings'],
  });
  // extra positionals are ignored (the id is the only one)
  return { idOrName: positionals[0] ?? null, flags };
}

// Decide the edit mode from parsed flags. Exactly one of {--body} | {--find+--replace}
// must be present; throws (caller maps to exit 2) on none, both, or a half-specified
// find/replace. `--replace` may legitimately be an empty string (delete the match), so
// presence is tested with `!= null`, not truthiness; `--all` is a real boolean here.
export function selectMode(flags) {
  const hasBody = flags.body != null;
  const hasFind = flags.find != null;
  const hasReplace = flags.replace != null;
  // plan 3973 (T2): --also <path-or-id> applies the SAME --find/--replace to a second plan
  // inside the same coordWrite commit — a body replace is per-file content, so combining it
  // with a second TARGET plan is a usage error rather than a silent no-op on the second file.
  try {
    parseEditArgs(
      Object.entries(flags)
        .filter(([name, value]) => ['body', 'also'].includes(name) && value != null)
        .map(([name]) => `--${name}=present`),
    );
  } catch (error) {
    throw new Error(`edit-plan: --body cannot be combined with --also. ${error.message}`);
  }
  if (hasBody && (hasFind || hasReplace))
    throw new Error('edit-plan: --body cannot be combined with --find/--replace');
  if (hasBody) return { mode: 'body', file: flags.body };
  if (hasFind || hasReplace) {
    if (!hasFind || !hasReplace)
      throw new Error('edit-plan: --find and --replace must be given together');
    return { mode: 'replace', find: flags.find, replace: flags.replace, all: flags.all === true };
  }
  throw new Error('edit-plan: need --body <file> OR --find <s> --replace <s>');
}

// plan 2729: --claimed-override "<reason>" footgun guard — mirrors move-plan's
// assertBlockedByOk shape for the identical parseFlags hazard (a value flag consumes its
// NEXT token unconditionally, so `--claimed-override --dry` would otherwise silently
// swallow --dry as the "reason"). Takes the whole `flags` object (not just the value) so
// a BARE trailing flag — `--claimed-override` as the last argv token, which parseFlags
// resolves to an explicit `undefined` value rather than an absent key — is distinguishable
// from the flag never being given at all (`flags['claimed-override']` reads `undefined`
// either way; `hasOwnProperty` does not). A flag genuinely absent is fine (nothing to
// override); present-but-empty or flag-shaped refuses loudly. Exported for the tests.
function validateEditValue(flags, name) {
  // Strict requireValues is grammar-wide; --replace intentionally accepts an empty
  // value, so these three flags still need their per-flag missing-value guard.
  if (Object.hasOwn(flags, name) && !String(flags[name] ?? '').trim())
    throw new Error(`edit-plan: --${name} requires a non-empty value`);
  const argv = Object.hasOwn(flags, name) ? [`--${name}=${flags[name] ?? ''}`] : [];
  try {
    parseEditArgs(argv);
  } catch (error) {
    const kind = name === 'also' ? 'plan id/basename' : 'reason';
    throw new Error(`edit-plan: --${name} looks like a flag, not a ${kind}. ${error.message}`);
  }
}

export function assertClaimedOverrideOk(flags) {
  validateEditValue(flags, 'claimed-override');
}

export function assertAllowRegressOk(flags) {
  validateEditValue(flags, 'allow-regress');
}

// plan 3973 review fix (finding c8ff04): --also shares the identical parseFlags footgun as
// --claimed-override above — a BARE trailing `--also` (last argv token, nothing after it)
// resolves to an explicit `undefined` value rather than an absent key, and the downstream
// `alsoIdOrName != null` check then reads that as "flag not given" and silently skips the
// second plan entirely while the primary edit still commits and reports success. Same
// hasOwnProperty distinction as assertClaimedOverrideOk: a flag genuinely absent is fine
// (no --also requested); present-but-empty or flag-shaped refuses loudly instead of
// silently no-op'ing half the requested edit. Exported for the tests.
export function assertAlsoOk(flags) {
  validateEditValue(flags, 'also');
}

// plan 2729: claimed-plan edit guard — the pure verdict half over claim-plan's
// planStatus result, mirroring move-plan.mjs's claimHolderError (plan 2082) VERBATIM in
// predicate and failure handling: unheld or self-held → proceed (null); a foreign hold, or
// a held ref whose claim message failed to parse (holder null, self-hold unprovable) →
// refuse. `selfIdKnown=false` (no coordination identity in the environment) cannot
// distinguish self from foreign, so it refuses CONSERVATIVELY, same as move-plan's guard.
// The ONLY divergence from move-plan's wording is the sanctioned way through: edit-plan
// names BOTH channels (send the change to the executor, or the reasoned override) and
// points at `--claimed-override "<reason>"`, never move-plan's bare `--force`.
export function editClaimHolderError(status, { basename, selfIdKnown = true } = {}) {
  if (!status?.held) return null; // unheld
  if (status.youAreHolder) return null; // self-held
  const who = describeClaimHolder(status);
  const unprovable = selfIdKnown
    ? ''
    : ' NOTE: this environment has no coordination session identity, so a self-held claim cannot ' +
      'be proven yours — if you are the holder, --claimed-override "<reason>" is the ' +
      'sanctioned way through.';
  return (
    `edit-plan: ${basename} is CLAIMED by ${who} — refusing to edit a plan another session ` +
    `is executing (plan 2729; ${claimRef(status.planId)}). Send the change to the ` +
    `executor instead (SendMessage or the board), or re-run with --claimed-override ` +
    `"<reason>" (the reason is stamped into the commit subject).${unprovable}`
  );
}

// Pure literal find→replace. String#replace with a STRING pattern hits only the first
// occurrence AND honours `$&`/`$1` in the replacement — so we pass a FUNCTION replacer
// (treated literally) for the first-only case, and split/join (fully literal) for --all.
//
// plan 4324: the find/replace runs over the plan with its GENERATED blockedBy/blockedReason
// frontmatter mirror removed (findScope). blockedReason is a literal copy of the body's
// Blocked-by text, so without this a `--find` aimed at the Blocked-by line would hit the
// frontmatter copy FIRST (single-replace mode), the post-edit mirror sync would then restore
// that copy from the untouched body, and the edit would vanish as a silent no-op. The caller
// re-derives the mirror from the edited body afterwards (syncMirrorOnDisk).
export function findScope(content) {
  return stripBlockedByMirror(content);
}
export function applyFindReplace(content, find, replace, all) {
  if (find === '') throw new Error('edit-plan: --find must be a non-empty string');
  const scoped = findScope(content);
  if (all) return scoped.split(find).join(replace);
  return scoped.includes(find) ? scoped.replace(find, () => replace) : content;
}

// plan 1642: stale-base guard helpers for --body. Minimal, single-line-scalar frontmatter
// diffing — reuses build-index-lib's frontmatterEnd (the one shared fence rule) rather than
// re-deriving it, but does NOT need full YAML fidelity (unquoteYaml etc.): this is diagnostic
// text for a refusal message, not a comparison input (the actual stale/fresh decision in
// mutate() below is a byte-exact full-content compare, never a frontmatter-only one — a body
// that changed OUTSIDE the frontmatter block, e.g. a checkbox tick, must still refuse).
function frontmatterMap(content) {
  const lines = String(content ?? '').split(/\r?\n/);
  const end = frontmatterEnd(lines);
  const map = new Map();
  if (end === -1) return map;
  for (let i = 1; i < end; i++) {
    const m = lines[i].match(/^([A-Za-z0-9_]+):\s*(.*)$/);
    if (m) map.set(m[1], m[2].trim());
  }
  return map;
}

// Every frontmatter key whose value differs between `baseContent` and `masterContent`
// (added, removed, or changed) — sorted for stable message text. `baseValue`/`masterValue`
// are `null` when the key is absent on that side (vs. present with an empty scalar).
export function diffFrontmatterKeys(baseContent, masterContent) {
  const baseMap = frontmatterMap(baseContent);
  const masterMap = frontmatterMap(masterContent);
  const keys = new Set([...baseMap.keys(), ...masterMap.keys()]);
  const diffs = [];
  for (const key of keys) {
    const baseValue = baseMap.has(key) ? baseMap.get(key) : null;
    const masterValue = masterMap.has(key) ? masterMap.get(key) : null;
    if (baseValue !== masterValue) diffs.push({ key, baseValue, masterValue });
  }
  return diffs.sort((x, y) => x.key.localeCompare(y.key));
}

// Frontmatter stamp keys whose clobber is the worst case this guard exists to prevent (the
// plan-1635 incident: a --body replace reverted a spec-pass's `stage`/`specReview` stamps) —
// called out on their own loud line, separate from any other (lower-stakes) frontmatter drift.
export const PROTECTED_STAMP_KEYS = new Set([
  'stage',
  'specReview',
  'specReviewBy',
  'specCost',
  'execModel',
  'cloudExec',
  'cloudEnv',
  'loop',
  'spendClass',
  'evidence',
  'priority',
  'bulkShaped',
]);

function protectedSections(content) {
  const headings = new Map();
  const count = (stem) => headings.set(stem, (headings.get(stem) ?? 0) + 1);
  const live = stripFencedBlocks(String(content ?? ''));
  for (const line of live.split('\n')) {
    const heading = /^##[ \t]+(.+)$/.exec(line);
    const bold = /^ {0,3}(\*\*.*)$/.exec(line);
    if (bold && SPEC_VERDICT_MARKER_RX.test(bold[1])) {
      count('Spec-pass verdict');
      continue;
    }
    if (!heading) continue;
    const text = heading[1].trim();
    if (SPEC_VERDICT_MARKER_RX.test(`## ${text}`)) {
      count('Spec-pass verdict');
      continue;
    }
    const specPass = /^Spec-pass\b(?:[ \t]+(\w+)\b)?/.exec(text);
    if (specPass) {
      count(specPass[1] ? `Spec-pass ${specPass[1].toLowerCase()}` : 'Spec-pass');
      continue;
    }
    const stem =
      /^(Execution notes|Grill questions|Files this plan changes|Session decisions|Operator rulings?|Inherited premises)\b/.exec(
        text,
      );
    if (stem) count(stem[1] === 'Operator ruling' ? 'Operator rulings' : stem[1]);
  }
  return headings;
}

export function bodyRegressions(liveContent, bodyContent, { liveRel } = {}) {
  const live = frontmatterMap(liveContent);
  const body = frontmatterMap(bodyContent);
  const findings = [];
  if (
    live.has('stage') &&
    (!body.has('stage') ||
      (readFrontmatterScalar(liveContent, 'stage') === 'specced' &&
        readFrontmatterScalar(bodyContent, 'stage') === 'stub'))
  )
    findings.push({ kind: 'stage', key: 'stage', message: 'stage lowered or dropped' });
  for (const key of PROTECTED_STAMP_KEYS)
    if (live.has(key) && !body.has(key))
      findings.push({ kind: 'key', key, message: `dropped protected key: ${key}` });
  const sections = protectedSections(bodyContent);
  for (const [section, liveCount] of protectedSections(liveContent)) {
    const bodyCount = sections.get(section) ?? 0;
    if (bodyCount < liveCount)
      findings.push({
        kind: 'section',
        section,
        message: `dropped protected section: ${section}${bodyCount ? ` (${bodyCount} of ${liveCount} kept)` : ''}`,
      });
  }
  if (statusOf(liveRel ?? '') === ARCHIVE_FOLDER)
    findings.push({ kind: 'archive', message: `archive target: ${liveRel}` });
  return findings;
}

// The refusal thrown from mutate() when master's copy of the plan changed since the base the
// caller's --body content was authored against, AND the caller's content doesn't already
// match master (an idempotent re-run / already-applied edit) — see the module header comment
// for the full incident this closes. Not a caught error class: mutate()'s throw propagates
// straight out of coordWrite to main()'s top-level catch, which prints
// `.message` and exits 1 — a loud, attributable refusal, never a silent clobber.
export function staleBaseRefusalMessage(basename, baseContent, masterContent) {
  const diffs = diffFrontmatterKeys(baseContent, masterContent);
  const loud = diffs.filter((d) => PROTECTED_STAMP_KEYS.has(d.key));
  const rest = diffs.filter((d) => !PROTECTED_STAMP_KEYS.has(d.key));
  const fmt = (d) => `${d.key}: ${d.baseValue ?? '(absent)'} → ${d.masterValue ?? '(absent)'}`;
  const lines = [];
  if (loud.length)
    lines.push(`  CLOBBER RISK — frontmatter stamp(s) changed: ${loud.map(fmt).join(', ')}`);
  if (rest.length) lines.push(`  other frontmatter changes: ${rest.map(fmt).join(', ')}`);
  if (!diffs.length)
    lines.push('  (no frontmatter-key changes detected — the body prose itself differs)');
  return (
    `edit-plan: refusing --body replace of ${basename} (plan 1642 stale-base guard) — ` +
    `master's copy changed since your base and your new content does not already match it. ` +
    `A --body replace is a full-file overwrite; coordWrite's freshen-and-retry would ` +
    `otherwise re-apply your STALE content over whatever landed on master since you read it, ` +
    `silently reverting it (the exact 2026-07-09 plan-1635 incident this guard exists to ` +
    `prevent).\n` +
    lines.join('\n') +
    `\nRe-read ${basename} with node scripts/plan-store-ref.mjs read ${basename} (use baseSha and --raw), re-author --body from that fresh copy, ` +
    `or use --find/--replace instead (it re-applies against the fresh base on every retry and ` +
    `no-ops if its target text is already gone — safe by construction).`
  );
}

// plan 3079: does an incoming --body replace DROP frontmatter that the fresh master content
// currently has? True only when the body has NO frontmatter fence at all while master HAS
// one — a body that carries its OWN (possibly different) frontmatter block is a deliberate
// wholesale replace and is left alone (current contract unchanged, per the spec-pass). Reuses
// build-index-lib's frontmatterEnd — the one shared fence rule — rather than re-deriving it.
export function wouldDropFrontmatter(bodyContent, masterContent) {
  const bodyLines = String(bodyContent ?? '').split(/\r?\n/);
  const masterLines = String(masterContent ?? '').split(/\r?\n/);
  return frontmatterEnd(bodyLines) === -1 && frontmatterEnd(masterLines) !== -1;
}

// The refusal thrown from mutate() when wouldDropFrontmatter(bodyBytes, freshMasterContent) is
// true and the caller didn't pass --allow-frontmatter-drop — see the module header comment
// (plan 3079) for the full incident this closes. Names every frontmatter key `masterContent`
// currently carries (via the module-private frontmatterMap — no new parser), so the caller
// sees exactly what a blind --body replace would delete.
export function frontmatterDropRefusalMessage(basename, masterContent) {
  const keys = [...frontmatterMap(masterContent).keys()].sort();
  return (
    `edit-plan: refusing --body replace of ${basename} (plan 3079 frontmatter-drop guard) — ` +
    `the incoming --body file has no frontmatter fence, but master's current copy has one. ` +
    `A --body replace is a full-file overwrite, so this would silently DELETE every ` +
    `frontmatter stamp: ${keys.join(', ')}.\n` +
    `Add a frontmatter fence (---\\n...\\n---) to the top of your --body file carrying the ` +
    `keys you want to keep, or re-run with --allow-frontmatter-drop if dropping them is ` +
    `intentional.`
  );
}

// plan 3341: does the post-edit body's `execModel:` value survive validation against
// the shared VALID_EXEC_MODELS enum? Neither --body nor --find/--replace previously
// checked this at all — either mode can write ANY string into the frontmatter, so a
// typo (or a hand-authored lane nothing recognizes) would silently defeat the
// fail-closed lane resolver claim-plan-lib.mjs's resolveExecLane exists to be (that
// resolver THROWS on an unrecognized value rather than defaulting it to claude — an
// edit-plan write that skipped validation was the one path that could still hand it
// a bad value). Pure — exported for the test, mirroring the shape of this file's
// other refusal-message helpers (staleBaseRefusalMessage, frontmatterDropRefusalMessage)
// rather than inlining the string at the call site. An absent/blank value is fine
// (reads as claude, same default canonicalExecLane documents) — only a NON-EMPTY,
// unrecognized value is refused.
export function invalidExecModelMessage(basename, value) {
  return (
    `edit-plan: refusing to write execModel: "${value}" to ${basename} — must be one of ` +
    `${KNOWN_EXEC_LANES.join(' / ')} (absent ` +
    `reads as claude). Likely a typo; fix the value, or if this is a genuinely new lane, teach ` +
    `it to exec-model-default-lib.mjs's KNOWN_EXEC_LANES first (plan 3341).`
  );
}

// plan 3973 review fix (finding 928ae6, "writer-trace" b1bedd/29d432/f2d35a): the --find
// presence check, run identically for the primary plan and for --also's second plan — a
// shared function so the two call sites cannot drift into different wording or, worse,
// one of them silently skipping the check. `alsoTag` is the "(--also)" suffix the second
// plan's message carries so a scraped stderr always says WHICH plan the refusal is about.
export function requireFindPresent(basename, body, find, { alsoTag = '' } = {}) {
  if (findScope(body).includes(find)) return; // plan 4324: never matches the generated mirror
  throw new Error(
    `edit-plan: --find string not found in ${basename}${alsoTag} — nothing applied. ` +
      `(Check the find string; or, if you already applied this edit, that's expected.)`,
  );
}

// Validate lane edits without changing the file identity.
export function finalizeExecModelEdit(rel, beforeBody, afterBody) {
  const basename = rel.split('/').pop();
  const oldValue = readFrontmatterScalar(beforeBody, 'execModel');
  const newValue = readFrontmatterScalar(afterBody, 'execModel');
  const newExecModel = newValue.trim().toLowerCase();
  const status = statusOf(rel);
  // Plan 5390 R1: archived plans keep historical stamps; validate all other invalid values.
  const preservesArchivedStamp = status === ARCHIVE_FOLDER && oldValue === newValue;
  if (!preservesArchivedStamp && newExecModel && !VALID_EXEC_MODELS.includes(newExecModel)) {
    throw new Error(invalidExecModelMessage(basename, newExecModel));
  }
  return { finalRel: rel, renaming: false };
}

// plan 4324: `content` with its blockedBy/blockedReason frontmatter mirror brought into
// agreement with the folder `rel` sits in, via the ONE shared authority (blocked-by-lib's
// syncBlockedByMirror). `dirOrIo` is the tree whose tracked plans resolve blocker basenames — a
// checkout directory or an io (plan 5400: the tip reader with this write's changes overlaid) —
// listed lazily, only when a mirror is actually written.
export function mirrorSyncedContent(dirOrIo, rel, content) {
  return syncBlockedByMirror(content, {
    folder: statusOf(rel),
    basename: rel.split('/').pop(),
    planRels: () => lsPlans(dirOrIo),
  });
}

// plan 4357: an edit that REWRITES the Blocked-by line of a plan resting in waiting-blocked/
// must leave a line that names a real blocking plan — the land step unblocks by plan id only.
// Judged on the POST-edit body, and only when the edit actually changed the Blocked-by line(s)
// (an unrelated edit to a legacy offender is never refused for it). `planRels` may be a thunk
// (the tracked plan list is only read when the rule can fire). Throws; returns nothing.
export function assertBlockedByEditNamesPlan(rel, before, after, planRels) {
  if (statusOf(rel) !== WAITING_BLOCKED_FOLDER) return;
  if (blockedByLines(after).join('\n') === blockedByLines(before).join('\n')) return; // untouched
  const basename = rel.split('/').pop();
  // only LIVE lines are judged (the same liveness `stamp-blocked-by --check` uses)
  const lines = liveBlockedByLines(after);
  if (!lines.length)
    throw new Error(
      `edit-plan: refusing to remove, clear or strike ${basename}'s Blocked-by line while it rests in ` +
        'waiting-blocked/. Name the blocking PLAN by number, or take the plan out of waiting-blocked/ ' +
        'with `node scripts/move-plan.mjs <id> ready` instead of clearing the line in place.',
    );
  const rels = typeof planRels === 'function' ? planRels() : planRels;
  if (blockedByNamesPlan(lines, makePlanBasenameResolver(rels).has, claimedIdOfBasename(basename)))
    return;
  throw new Error(
    `edit-plan: refusing to rewrite ${basename}'s Blocked-by line to one that names no plan ` +
      `(now: "${lines.join(' ').slice(0, 200)}"). A waiting-blocked/ plan must name its blocking ` +
      'PLAN by number so the land step can unblock it; if no plan exists for the condition yet, ' +
      'mint one first with `node scripts/next-plan-id.mjs claim …` and name its number.',
  );
}

// plan 3244: the message printed (exit 2) when --body is given with no --base-sha.
// Mandatory read-time base capture keeps full-body edits from silently overwriting siblings.
// The caller supplies whether the legacy master recipe is still available.
//
// Known residual (plan 3244 item 4, deliberately not chased further in this plan): a caller
// that runs `rev-parse` at WRITE time instead of at the moment they actually READ the plan
// recreates the auto-capture hole behaviorally — tooling has no way to see when the author
// truly read the content --body was composed from, so this wording ("the sha you authored
// from", read-time not write-time) is the mitigation, not a structural fix. Content heuristics
// (section-drop detection etc.) are explicitly out of scope here — plan-3079's frontmatter-drop
// guard already covers the worst structural clobber.
export function missingBaseShaRefusalMessage(idOrName, legacy = true) {
  return (
    `edit-plan: --body requires --base-sha <blob-sha> (plan 3244). ` +
    `Capture the sha AT READ TIME, never recompute it at write time:\n` +
    `  1. Run node scripts/plan-store-ref.mjs read ${idOrName} --raw > <file> and record the baseSha it prints on stderr RIGHT THEN.\n` +
    `  2. Author --body's content from exactly that file.\n` +
    `  3. Pass --base-sha <baseSha> from step 1.\n` +
    (legacy
      ? `Legacy master view: git show origin/master:<legacy-plan-path>; record git rev-parse origin/master:<legacy-plan-path> at read time.\n`
      : '') +
    `Re-reading just before writing recreates the auto-capture hole; use the sha you authored from.`
  );
}

// plan 4358: the stale-base guard compares LF git blobs against files that may sit CRLF on disk
// (a Windows-authored --body file written as-is). Normalise at every READ site so the compares,
// the frontmatter-drop guard and the final write all see LF.
function toLf(text) {
  return text.replace(/\r\n/g, '\n');
}

// plan 3973 (T2): the plan-2729 claim-holder guard, factored so `--also`'s second plan gets
// the SAME protection as the primary one instead of a hand-duplicated copy. `overrideReason`
// skips the check entirely for BOTH plans (mirrors the pre-3973 single-plan behavior — a
// caller who already asserted --claimed-override accepts the risk for whichever plan(s) this
// edit touches). Returns the refusal message string, or `null` when clear to proceed
// (unheld, self-held, or a transient read failure — fail-open, WARNing to stderr).
function claimGuardMessage(repoDir, basenameX, { overrideReason, coordinationId }) {
  if (overrideReason) return null;
  const claimsId = claimedIdOfBasename(basenameX);
  if (!claimsId) return null;
  let status = null;
  let readOk = false;
  try {
    status = planStatus(repoDir, claimsId, { selfId: coordinationId });
    readOk = true;
  } catch (e) {
    console.error(
      `edit-plan: WARN — claim-holder read failed for ${claimRef(claimsId)} ` +
        `(${(e.message || '').trim().slice(0, 200)}); proceeding unguarded.`,
    );
  }
  if (!readOk) return null;
  return editClaimHolderError(status, {
    basename: basenameX,
    selfIdKnown: Boolean(coordinationId),
  });
}

export async function main() {
  let idOrName, flags;
  try {
    ({ idOrName, flags } = parseEditArgs(process.argv.slice(2)));
  } catch (e) {
    console.error(e.message);
    return 2;
  }
  enablePlanStoreTimings('edit-plan', { force: flags.timings === true });
  const dry = flags.dry === true;
  if (!idOrName) {
    console.error(
      'usage: edit-plan.mjs <id|basename> (--body <file> --base-sha <sha> | --find <s> ' +
        '--replace <s> [--all] [--also <id|basename>]) [--message "<subj>"] [--dry] ' +
        '[--claimed-override "<reason>"] [--allow-regress "<reason>"]',
    );
    return 2;
  }

  let sel;
  try {
    sel = selectMode(flags);
  } catch (e) {
    console.error(e.message);
    return 2;
  }

  // plan 2729: validate the override reason BEFORE anything else looks at it — same
  // fail-fast-in-the-producer discipline as move-plan's --blocked-by footgun check.
  try {
    assertClaimedOverrideOk(flags);
    assertAllowRegressOk(flags);
    // plan 3973 review fix (finding c8ff04): same fail-fast-before-anything-else timing as
    // the override check above — a bare/flag-shaped --also must refuse before any coord
    // lock or plan resolution, never silently degrade to "no --also given".
    assertAlsoOk(flags);
  } catch (e) {
    console.error(e.message);
    return 2;
  }

  const mainDir = resolveMain();

  // --body's source is an INDEPENDENT file (a scratch the caller wrote), not the plan
  // base — its bytes are read ONCE here, before any publish (the scratch lives in the
  // caller's checkout), and replayed verbatim on every publish
  // attempt — GUARDED, since plan 1642, by baseContent below. (The --find/--replace path
  // below differs: it reads the tip's plan blob on each attempt, because its
  // transform depends on the base content, which is what already makes it stale-base-safe.)
  let bodyBytes = null;
  // plan 1642: the stale-base guard's reference point for --body — see the module header
  // comment. Captured ONCE here, before any publish, same timing as bodyBytes, so it
  // reflects "what the caller's checkout showed right as this command started" — NOT
  // master's live tip (that's read fresh from the tip on every publish attempt below).
  let baseContent = null;
  if (sel.mode === 'body') {
    const bodyAbs = join(mainDir, sel.file);
    const srcPath = existsSync(sel.file) ? sel.file : existsSync(bodyAbs) ? bodyAbs : null;
    if (!srcPath) {
      console.error(`edit-plan: --body file not found: ${sel.file}`);
      return 2;
    }
    bodyBytes = toLf(readFileSync(srcPath, 'utf8'));

    // plan 1642 review fix [E] / plan 3244: the capture below is ONLY consumed inside the real
    // publish path further down — the `dry` branch (next block) returns before ever
    // reaching it. Skip the whole --base-sha requirement + resolve when `dry` is true, so "a
    // --dry must stay cheap and contention-free" (see the dry branch's own comment) actually
    // holds for --body too, instead of paying for a git subprocess whose result is immediately
    // discarded — and a --dry preview never refuses over a flag it never needed.
    if (!dry) {
      const baseSha = flags['base-sha'];
      // plan 3244: --base-sha is now REQUIRED — the auto-capture fallback that used to fill
      // this in (plan 1642 review fix [A]) is retired; see the module header for why it never
      // actually protected anything. Refuse HERE, before anything is fetched or published —
      // exit 2, no plan-2729 claim check run on an edit that can never
      // proceed.
      if (!baseSha) {
        let legacy = false;
        try {
          legacy = planStoreStatus(mainDir).legacyView !== 'retired';
        } catch {
          // A failed fetch teaches only the store recipe; only a successful status
          // reporting a non-retired view enables the legacy recipe.
        }
        console.error(missingBaseShaRefusalMessage(idOrName, legacy));
        return 2;
      }
      // Resolve once at read time, never again inside the publication retry.
      try {
        const gitObject = (args) =>
          execFileSync('git', ['-C', mainDir, ...args], {
            encoding: 'utf8',
            env: gitRepoIsolatedEnv(),
            maxBuffer: GIT_MAXBUFFER,
          });
        const type = gitObject(['cat-file', '-t', baseSha]).trim();
        if (type === 'commit') {
          baseContent = toLf(resolvePlanBase(mainDir, idOrName, { plansSha: baseSha }).text);
        } else if (type === 'blob') {
          const blob = gitObject(['cat-file', '-p', baseSha]);
          if (blob.trimStart().startsWith('{')) {
            const record = JSON.parse(blob);
            baseContent = toLf(
              record &&
                typeof record.text === 'string' &&
                typeof record.path === 'string' &&
                typeof record.key === 'string'
                ? record.text
                : blob,
            );
          } else baseContent = toLf(blob);
        } else throw new Error(`unsupported base object type: ${type}`);
      } catch (e) {
        console.error(
          `edit-plan: --base-sha ${baseSha} did not resolve to a readable blob in ${mainDir} ` +
            `— use baseSha from node scripts/plan-store-ref.mjs read ${idOrName}, a plans-ref commit, ` +
            `or a records/<id>.json blob. ${e.message}`,
        );
        return 2;
      }
    }
  }

  if (dry) {
    // Dry preview resolves against the authoritative snapshot (fetched, never published), the same source the real path uses.
    let rel;
    try {
      rel = resolvePlanRel(lsPlans(readPlanSnapshot(mainDir).io), idOrName);
    } catch (e) {
      console.error(e.message);
      return 2;
    }
    const message = flags.message || `docs(plans): edit ${rel.split('/').pop()}`;
    console.log(`[dry] edit ${rel} (${sel.mode}) → commit "${message}" + push via coordWrite`);
    return 0;
  }

  // Resolve the session identity before any publish, including claimed-override.
  // Ambiguity must not be caught as a remote-read failure and allowed through.
  let coordinationId;
  try {
    coordinationId = coordinationSessionId();
  } catch (e) {
    console.error(`edit-plan: ${e.message}`);
    return 2;
  }

  // plan 5400 Phase 2 step B: the whole edit is computed from the origin/master tip through a
  // tree reader and published by coordWrite — see the module header for the two-pass shape.
  // A refusal thrown from either pass's `mutate` carries `editExit` (2: the once-per-invocation
  // usage-class refusals that used to `return 2` from the checkout callback); any other throw —
  // the stale-base, frontmatter-drop, regression, Blocked-by and board refusals — propagates to
  // the top-level catch and exits 1, exactly as a throw out of the old coordWrite mutate() did.
  const refusal = (message) => Object.assign(new Error(message), { editExit: 2 });
  const overrideReason = flags['claimed-override'];
  const alsoIdOrName = flags.also;
  const printed = new Set(); // a recompute on a newer tip never repeats a note or a warning
  const warnOnce = (message) => {
    if (printed.has(message)) return;
    printed.add(message);
    console.error(message);
  };

  // Pinned on the first tip the edit is computed on (the read pass): which plan(s) it targets,
  // the plan-2729 claim guard, the --find presence check and --body's normalized bytes — the
  // checks the old checkout callback ran ONCE before coordWrite. A newer tip never re-resolves.
  let pin = null;
  const pinOn = (io) => {
    let rel;
    try {
      rel = resolvePlanRel(lsPlans(io), idOrName);
    } catch (e) {
      throw refusal(e.message);
    }
    const basename = rel.split('/').pop();
    // plan 2729: claimed-plan edit guard — refuse to mutate a plan whose claim ref is held by
    // ANOTHER session (see editClaimHolderError above for the full rationale: the 2026-08-02
    // plan-2724 incident). Runs ONCE per invocation, here — after plan resolution and before
    // either edit-mode path — matching move-plan's "one check per invocation, planStatus does
    // its own remote read" discipline. `--claimed-override "<reason>"` (already validated
    // above) skips it; its reason is stamped into the commit subject below. A transient
    // claim-read failure WARNs and proceeds unguarded (fail-open, same as move-plan).
    const guard = timedPhase('claimGuard', () =>
      claimGuardMessage(mainDir, basename, { overrideReason, coordinationId }),
    );
    if (guard) throw refusal(guard);

    // plan 3973 (T2): --also <id|basename> — resolve the SECOND plan this edit applies the
    // same --find/--replace to, guarded exactly like the primary (claim-holder check), BEFORE
    // either plan's body is judged. selectMode already refused --body + --also.
    let alsoRel = null;
    let alsoBasename = null;
    if (alsoIdOrName != null) {
      try {
        alsoRel = resolvePlanRel(lsPlans(io), alsoIdOrName);
      } catch (e) {
        throw refusal(e.message);
      }
      if (alsoRel === rel)
        throw refusal(`edit-plan: --also "${alsoIdOrName}" resolves to the SAME plan (${rel})`);
      alsoBasename = alsoRel.split('/').pop();
      const alsoGuard = timedPhase('claimGuard', () =>
        claimGuardMessage(mainDir, alsoBasename, { overrideReason, coordinationId }),
      );
      if (alsoGuard) throw refusal(alsoGuard);
    }

    const beforeBody = io.read(rel);
    let pinnedBody = null;
    if (sel.mode === 'body') {
      pinnedBody = bodyBytes;
    } else {
      // Find-absent is ambiguous — it could be a wrong find string OR an already-applied
      // re-run. A coordination tool must NEVER report success without actually applying an
      // edit, so we fail loud (exit 2) rather than guess "already done" from a coincidental
      // --replace substring. The message names both causes so a genuine re-run isn't alarming.
      try {
        requireFindPresent(basename, beforeBody, sel.find);
        if (alsoRel)
          requireFindPresent(alsoBasename, io.read(alsoRel), sel.find, { alsoTag: ' (--also)' });
      } catch (e) {
        throw refusal(e.message);
      }
    }
    return { rel, basename, alsoRel, alsoBasename, bodyBytes: pinnedBody };
  };

  // plan 3341 / 3973: execModel validation for
  // one plan, through the shared finalizeExecModelEdit. An unrecognized execModel is the exit-2
  // refusal it always was, and it fires before anything is published.
  const finalize = (rel, before, after) => {
    try {
      return finalizeExecModelEdit(rel, before, after);
    } catch (e) {
      throw refusal(e.message);
    }
  };

  // One attempt on one tip: everything the old coordWrite mutate() re-ran per retry, computed
  // as a change map instead of disk writes. Never touches disk, so a throw leaves nothing to undo.
  const attemptOn = (io, p) => {
    const { rel, basename, alsoRel, alsoBasename } = p;
    const vanished = (name) =>
      new Error(
        `edit-plan: ${name} vanished — moved/renamed by a concurrent session; ` +
          're-run edit-plan to re-resolve.',
      );
    // plan 4502 S5's shape, now structural: the plan is pinned to the path pass 1 resolved, so
    // a sibling's move or rename of it in between refuses here — it never resurrects a second
    // copy at the old path and never edits the moved copy under a stale subject.
    const fresh = io.read(rel);
    if (fresh === null) throw vanished(basename);
    const alsoFresh = alsoRel ? io.read(alsoRel) : null;
    if (alsoRel && alsoFresh === null) throw vanished(`${alsoBasename} (--also)`);

    let after;
    let primary;
    if (sel.mode === 'body') {
      after = p.bodyBytes;
      primary = finalize(rel, fresh, after);
      // plan 1642: stale-base guard — the tip's blob of the plan, read on EVERY attempt (never
      // memoized), so a sibling's write landing DURING this invocation's retry window is caught
      // exactly like one that landed before it started. Compares against the body too so an
      // idempotent re-run (content already matches master) is never mistaken for a conflict;
      // an unchanged tree then publishes nothing.
      const freshContent = toLf(fresh);
      // plan 4324: an idempotent re-run whose earlier run ALSO synced the frontmatter mirror
      // left master at body-plus-mirror, not body — still our own content, never a conflict.
      // Only computed when the cheap compares both miss.
      if (
        freshContent !== baseContent &&
        freshContent !== after &&
        freshContent !== mirrorSyncedContent(io, primary.finalRel, after).content
      ) {
        const withoutStatus = (text) => text.replace(/^\*\*Status:\*\*[^\n]*$/gm, '**Status:**');
        if (withoutStatus(baseContent) === withoutStatus(freshContent)) {
          const e = new Error(
            `edit-plan: refusing --body replace of ${basename}: your base differs from the stored copy only in its **Status:** line — ` +
              `either it was taken from the rendered view (plan-store-ref read's plan.text) or a sibling changed the Status line since your read. ` +
              `Re-read with node scripts/plan-store-ref.mjs read ${idOrName} --raw > <file>, author --body from that file, and pass the baseSha it prints.`,
          );
          e.editExit = 2;
          throw e;
        }
        throw new Error(staleBaseRefusalMessage(basename, baseContent, freshContent));
      }
      // plan 3079: frontmatter-drop guard — INDEPENDENT of the stale-base compare above (that
      // one is a race, this one is a caller-authoring bug). Judged against the tip's content on
      // this attempt, so a stamp landing between retries is still protected.
      if (!flags['allow-frontmatter-drop'] && wouldDropFrontmatter(after, freshContent)) {
        throw new Error(frontmatterDropRefusalMessage(basename, freshContent));
      }
      const waiveKeys =
        flags['allow-frontmatter-drop'] && frontmatterEnd(after.split(/\r?\n/)) === -1;
      const findings = bodyRegressions(freshContent, after, { liveRel: rel }).filter(
        (finding) => !(waiveKeys && (finding.kind === 'key' || finding.kind === 'stage')),
      );
      if (findings.length && !flags['allow-regress'])
        throw new Error(
          `refusing body regression for ${basename}:\n` +
            findings.map((finding) => `- ${finding.message}`).join('\n') +
            '\nRe-read origin/master and merge the protected keys and sections into your body, ' +
            'or use --find/--replace. Intentional regression requires --allow-regress "<reason>".',
        );
    } else {
      // plan 3973 review fix (round 4, finding de5c83): --find/--replace re-applies to the fresh
      // tip on every attempt and silently no-ops for a plan whose find text is already gone —
      // safe for an idempotent re-run. But if only ONE of the two --also plans lost it since
      // pass 1 (a concurrent session's edit, not our own re-run), applying anyway would commit
      // half the requested multi-plan edit. Refuse that asymmetric case; both-gone still no-ops.
      if (alsoRel) {
        const primaryHasFind = findScope(fresh).includes(sel.find);
        const alsoHasFind = findScope(alsoFresh).includes(sel.find);
        if (primaryHasFind !== alsoHasFind) {
          throw new Error(
            `edit-plan: refusing --also edit of ${basename} + ${alsoBasename} — --find is ` +
              `present in only one of the two plans as of this retry (a concurrent session ` +
              `likely changed the other since coordWrite's last freshen). Re-run edit-plan ` +
              `to re-resolve against current content rather than committing half the ` +
              `requested multi-plan edit.`,
          );
        }
      }
      after = applyFindReplace(fresh, sel.find, sel.replace, sel.all);
      primary = finalize(rel, fresh, after);
    }
    let also = null;
    let alsoAfter = null;
    if (alsoRel) {
      alsoAfter = applyFindReplace(alsoFresh, sel.find, sel.replace, sel.all);
      also = finalize(alsoRel, alsoFresh, alsoAfter);
    }

    const changes = { [rel]: after };
    if (alsoRel) changes[alsoRel] = alsoAfter;

    // plan 4357: refuse a Blocked-by rewrite on a waiting-blocked/ plan that names no plan.
    assertBlockedByEditNamesPlan(primary.finalRel, fresh, after, () =>
      lsPlans(overlayIo(io, changes)),
    );
    if (alsoRel)
      assertBlockedByEditNamesPlan(also.finalRel, alsoFresh, alsoAfter, () =>
        lsPlans(overlayIo(io, changes)),
      );
    // plan 4324: an edit can rewrite (or remove, or add) a plan's **Blocked-by:** line, so
    // re-derive the blockedBy/blockedReason frontmatter mirror from the post-edit body of every
    // plan this write touches, through the ONE shared authority — set on a waiting-blocked/ plan
    // with a live line, stripped everywhere else. Blocker basenames resolve against the tree
    // this commit publishes.
    const syncMirror = (finalRel) => {
      const r = mirrorSyncedContent(overlayIo(io, changes), finalRel, changes[finalRel]);
      changes[finalRel] = r.content;
      if (r.mirror?.unresolvedIds.length)
        warnOnce(
          `edit-plan: WARNING — ${finalRel.split('/').pop()}'s blockedBy names plan id(s) no tracked ` +
            `plan file resolves: ${r.mirror.unresolvedIds.join(', ')} (unknown ids are left out of blockedBy; plan 4357).`,
        );
    };
    syncMirror(primary.finalRel);
    if (alsoRel) syncMirror(also.finalRel);

    // plan 2378 step 2: board invariants against the post-mutation tree (the tip with this change
    // map laid over it), BEFORE anything is published — the publish runs no git hooks. Scoped to
    // the plan files this edit touches; a pre-existing violation elsewhere never blocks you.
    // `--force` waives ONLY the axis-A live-Blocked-by refusal; the stage/folder invariant is
    // never waivable.
    assertBoardInvariants(validationPlanIo(io, changes), Object.keys(changes), {
      tool: 'edit-plan',
      allowLiveBlockedBy: !!flags.force,
    });

    return {
      changes,
      finalRel: primary.finalRel,
      renaming: primary.renaming,
      alsoFinalRel: also?.finalRel ?? null,
      alsoRenaming: Boolean(also?.renaming),
      // plan 4395 F6: what the queue promote judges a raise on (primary + --also).
      raised: [
        { basename: primary.finalRel.split('/').pop(), before: fresh, after },
        ...(alsoRel
          ? [{ basename: also.finalRel.split('/').pop(), before: alsoFresh, after: alsoAfter }]
          : []),
      ],
    };
  };

  const computeOn = (reader) => {
    const io = reader.io ?? ioFromReader(reader);
    pin ??= pinOn(io);
    return { tip: reader.sha, ...attemptOn(io, pin) };
  };

  let computed;
  let res;
  try {
    // Pass 1, the read pass: compute on ONE fresh snapshot (plan 5476 T1) — the same reader the
    // write pass hands `mutate`, so every refusal above still fires before anything publishes,
    // but no publish machinery runs and the MAIN view is refreshed once, by the write pass.
    timedPhase('readPass', () => {
      computed = computeOn(readPlanSnapshotForWrite(mainDir).reader);
    });

    // plan 2729: a supplied --claimed-override reason is stamped into the commit subject
    // regardless of --message, so the override always carries provenance — whether or not the
    // guard would actually have refused.
    const baseMessage =
      flags.message ||
      `docs(plans): edit ${pin.basename}${pin.alsoRel ? ` + ${pin.alsoBasename}` : ''}`;
    const claimedMessage = overrideReason
      ? `${baseMessage} [claimed-override: ${overrideReason}]`
      : baseMessage;
    const message = flags['allow-regress']
      ? `${claimedMessage} [allow-regress: ${flags['allow-regress']}]`
      : claimedMessage;

    // Pass 2, the write pass: publish pass 1's change map; a newer tip recomputes on that tip.
    res = timedPhase('writePass', () =>
      coordWrite(mainDir, {
        tool: 'edit-plan',
        message,
        relPaths: [pin.rel, ...(pin.alsoRel ? [pin.alsoRel] : [])],
        mutate: (reader) => {
          if (reader.sha !== computed.tip) computed = computeOn(reader);
          return computed.changes;
        },
      }),
    );
  } catch (e) {
    if (e?.editExit) {
      console.error(e.message);
      return e.editExit;
    }
    throw e;
  }

  const renameNote = computed.renaming ? ` (renamed to ${computed.finalRel.split('/').pop()})` : '';
  const alsoRenameNote = computed.alsoRenaming
    ? ` (renamed to ${computed.alsoFinalRel.split('/').pop()})`
    : '';
  const alsoNote = pin.alsoRel ? ` + ${pin.alsoBasename}${alsoRenameNote}` : '';
  console.log(
    res?.noop
      ? `edit-plan: ${pin.basename}${alsoNote} — already up to date (no change to push).`
      : `edit-plan: ${pin.basename}${alsoNote} — committed + pushed${renameNote}.`,
  );
  // plan 4395 F6: the queue promote runs AFTER the durable publish, never inside `mutate`
  // (which the primitive may replay on a lease rejection).
  timedPhase('queuePromote', () =>
    promoteRaisedPlans(computed.raised, { session: coordinationId }),
  );
  return 0;
}

// plan 4395 F6 — the STAMPING side of "a raise reaches the queue". The waiter's own
// self-promote (F5) cannot reach a parked or dead waiter (plan 4342's exact case), so when this
// edit RAISES a plan to `high` the tool that wrote the stamp also tells the queue.
//
// True iff `afterBody` is a `high` plan and this edit RAISED it: the tier went from not-high to
// high, or a high plan's `priorityBy:` authority changed (the two-step raise that used to land the
// bare `high` first). A body tick on an already-high plan is not a raise — it must not pay a queue
// read on every checkbox.
export function raisedToHigh(beforeBody, afterBody) {
  if (readPriorityTier(afterBody) !== 'high') return false;
  return (
    readPriorityTier(beforeBody) !== 'high' ||
    readPriorityBy(beforeBody) !== readPriorityBy(afterBody)
  );
}

// Run one `landing-queue.mjs <args…>` and return its stdout. The real transport of
// promoteQueuedAfterRaise; tests inject their own `run`.
function runLandingQueue(args) {
  const script = scriptsFileFrom('landing-queue.mjs', dirname(fileURLToPath(import.meta.url)));
  return execFileSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: GIT_MAXBUFFER,
  });
}

// If `basename`'s plan is present in the landing queue, run the atomic `promote` verb once
// (plan 4395 F4). Called AFTER the durable coordWrite push, never inside mutate() (which coordWrite
// may replay on a rebase retry — a queue write there would run once per attempt). Queue slugs are
// the land slug (the plan's basename without `.md`, sometimes without its FABLE-/SOL- marker), so
// a slug matches on the exact basename OR the numeric plan id prefix. Every failure — an unreadable
// queue, a refused verb — is LOGGED and swallowed: the edit already landed, and the waiter-side
// self-promote (F5) is the second net.
// Promote every plan in `plans` ([{ basename, before, after }]) that this edit RAISED to high —
// the primary plan AND `--also`'s second plan (plan 4395 review C). Returns one
// promoteQueuedAfterRaise result per raised plan; never throws.
export function promoteRaisedPlans(plans, opts = {}) {
  return plans
    .filter((p) => raisedToHigh(p.before, p.after))
    .map((p) => promoteQueuedAfterRaise({ ...opts, basename: p.basename }));
}

const REPO_ROOT = repoRootFrom(dirname(fileURLToPath(import.meta.url)));

// Real reader for a batch's manifest text off origin/master (new folder path first, legacy
// second — the shared resolveManifestAtRef order). Throws / returns null when unreadable.
function readBatchManifestFromOrigin(slug) {
  const { raw } = resolveManifestAtRef(slug, (rel) =>
    execFileSync('git', ['show', `origin/master:${rel}`], {
      cwd: REPO_ROOT,
      env: gitRepoIsolatedEnv(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: GIT_MAXBUFFER,
    }),
  );
  return raw;
}

// If `basename`'s plan is present in the landing queue, run the atomic `promote` verb once
// (plan 4395 F4). Called AFTER the durable coordWrite push, never inside mutate() (which coordWrite
// may replay on a rebase retry — a queue write there would run once per attempt). Queue slugs are
// the land slug (the plan's basename without `.md`, sometimes without its FABLE-/SOL- marker), so
// a slug matches on the exact basename OR the numeric plan id prefix. A plan queued as a batch
// MEMBER sits under the batch's slug (`batch-…`): when no direct match exists, each queued
// `batch-…` entry's manifest (`readBatchManifest(slug)` → raw JSON text, default off
// origin/master) is checked for this plan id and that entry is promoted instead (plan 4395
// review D). Every failure — an unreadable queue, a refused verb, a missing manifest — is LOGGED
// and swallowed: the edit already landed, and the waiter-side self-promote (F5) is the second net.
export function promoteQueuedAfterRaise({
  basename,
  run = runLandingQueue,
  log,
  session,
  readBatchManifest = readBatchManifestFromOrigin,
}) {
  const say = log || ((m) => console.error(m));
  const stem = String(basename).replace(/\.md$/, '');
  const id = (stem.match(/^(\d{3,})-/) || [])[1];
  try {
    const status = JSON.parse(run(['status', '--json']));
    const entries = status.entries || [];
    let hit = entries.find((e) => e.slug === stem || (id && String(e.slug).startsWith(`${id}-`)));
    if (!hit && id) {
      for (const e of entries) {
        if (!String(e.slug).startsWith('batch-')) continue;
        try {
          const manifest = parseBatchManifest(readBatchManifest(e.slug));
          if (!manifest) throw new Error('no readable manifest');
          if (manifest.members.includes(id)) {
            hit = e;
            break;
          }
        } catch (err) {
          say(
            `edit-plan: WARN — could not read the manifest of queued batch ${e.slug} to look for ` +
              `${stem} (no promote from it): ${String(err?.message || err).trim()}`,
          );
        }
      }
    }
    if (!hit) return { promoted: false, reason: 'not-queued' };
    const out = run([
      'promote',
      hit.slug,
      '--json',
      ...(session ? ['--session', String(session)] : []),
    ]);
    let payload = {};
    try {
      payload = JSON.parse(out);
    } catch {
      /* non-JSON stdout — treat as promoted-unknown below */
    }
    return { promoted: payload.promoted !== false, slug: hit.slug, position: payload.position };
  } catch (e) {
    say(
      `edit-plan: WARN — could not promote ${stem} in the landing queue (the edit itself landed): ` +
        `${String(e?.stderr || e?.message || e).trim()}`,
    );
    return { promoted: false, reason: 'error' };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (c) => process.exit(c),
    (e) => {
      console.error('edit-plan:', e.message);
      process.exit(1);
    },
  );
}
