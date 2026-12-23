#!/usr/bin/env node
// scripts/record-review.mjs  (plan 337; rebuilt on the review record store by plan 5742 B1)
//
// Writes to ONE place: the plan's review record, `records/<planId>/review.json` on
// `refs/heads/coord/reviews` (scripts/coord/review-record-store.mjs). It writes no session-entry
// `Review:` marker and no findings sidecar any more (plan 5742 S7). The record is keyed by the
// patch-id of merge-base(origin/master)..tip over the REVIEWABLE paths only (S8), so a pure rebase,
// a merge of origin/master, or a commit that touches no reviewable path leaves it current, and
// there is nothing to repin.
//
// Two jobs:
//   1. a SELF-ATTESTED verdict (R1) for the review methods that have no runner of ours:
//      self-read, substitute, claude-review and code-review. The gpt-review runner writes its own
//      record (writer.kind 'runner'); this CLI refuses that method. The verdict is computed from
//      the findings (S9) and the caller's word must agree with it; NITS and BUGS-FOUND carry their
//      findings in the same write (S13).
//   2. dispositions on the record's findings (the land's FINDINGS_OPEN gate reads them).
const USAGE = `usage (run from INSIDE the plan's worktree, on its worktree-<slug> branch):
  node scripts/record-review.mjs <PASS|NITS|BUGS-FOUND> --review-method <method> [--findings <file.json>]
        [--review-stats <file.json>] [--finders N --verifiers N --adjudicated N] [--slug <slug>] [--dry]
    <method> is one of: self-read | substitute | claude-review | code-review (REQUIRED; the legacy name sonnet-review is read as claude-review).
      gpt-review is refused: the gpt-review runner records its own verdict.
    --findings  a JSON array of {file,line,summary,verdict?,kind?,preExisting?,blocksLand?,disposition?}
                (or an object {findings:[...]}). REQUIRED for NITS and BUGS-FOUND. The verdict is
                computed from the findings (any must-fix finding = BUGS-FOUND, any other finding =
                NITS, none = PASS); a verdict that disagrees is refused, naming the computed one.
    --review-stats / --finders / --verifiers / --adjudicated
                counts for a fan-out method (claude-review, code-review); they never set the method.
    --dry       print the record JSON and write nothing.
    --no-push   is refused: the review record store is remote by design (use --dry to preview).
  node scripts/record-review.mjs disposition <key...> (--plan <id> [--observed "<ref>"] | --fixed | --wontfix "<why>" | --reopen) [--slug <slug>] [--dry]
  node scripts/record-review.mjs disposition --key <k> [--key <k>...] (one of the four flags above) [--slug <slug>] [--dry]
  node scripts/record-review.mjs disposition --batch <file.json> [--slug <slug>] [--dry]
    --batch     a JSON array of {key, kind: fixed|plan|wontfix|reopen, value?, observed?}; ONE write.
    Every key is checked against the plan's review record before anything is written.
  node scripts/record-review.mjs repin
    is refused: review records are keyed by the reviewable patch-id; no repin is needed.`;
//
// The slug is the current branch with `worktree-` stripped (or --slug, which must name THIS
// worktree's branch, the plan-1105 guard); the record id is reviewSubjectId(slug) (the slug's plan
// id, or the whole slug for a batch-train, S15); the reviewed tip is the worktree HEAD.
//
// The wiki-decision nudge reads the same family record as the land checkpoint.

import { currentPlanIo } from './plan-reader-io.mjs';
import { changedPaths } from './git-range.mjs';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
// plan 3959 T2: the review-marker cluster moved to scripts/coord/review-markers.mjs; clampSubject
// stays in done-worktree-lib.mjs; wikiCheckpointNeeded moved to scripts/coord/wiki-checkpoint.mjs
// (plan 4096 T2) with its subject patterns as coord.config.json data.
import {
  MARKER_FAMILIES,
  REVIEW_METHODS,
  canonicalReviewLane,
  REVIEW_FANOUT_METHODS,
  normalizeDisposition,
  isMustFixFinding,
  pointsAtDebtList,
  planIdInTree,
  findingBlocksLand,
  sameCommitSha,
  markerIdentityMatch,
} from './review-markers.mjs';
// plan 5072 E7: the project land seams (scripts/project/land-seams.mjs, used only for the
// live-check nudge's handoffLiveCheckLine) are an INJECTED dependency, never an import: a coord
// module may not import scripts/project/** (Rule 3). The root shim scripts/record-review.mjs
// loads them optionally and passes them to `main(argv, { seams })`. Without them (a kit install
// with no project layer, or this file launched directly) the nudge is the same no-op it always
// was when the project module was absent.
let seams = null;
import { clampSubject } from './done-worktree-lib.mjs';
// Plan 4096 T2: the wiki-subject predicate comes from core, not from done-worktree-lib's
// re-export of scripts/project/land-seams.mjs — that edge is what blocked this command at the
// coord-kit closure gate. Same function; its pattern list is coord.config.json data now.
import { wikiCheckpointNeeded } from './wiki-checkpoint.mjs';
import { git, resolveRecordTarget } from './record-marker-cli.mjs';
import { fetchOriginBeforePatchId, rangePatchIdOnce, PATCH_ID_FETCH_REF } from './land-lib.mjs';
import {
  buildReviewRecord,
  familyKeyPatchId,
  reviewRecordCurrent,
  computeReviewVerdict,
  readReviewRecord,
  upsertReviewRecord,
  mergeReviewRecord,
  updateReviewRecord,
  applyDispositions,
  reviewKeyPatchId,
  reviewSubjectId,
} from './review-record-store.mjs';
import { coordinationSessionId } from './coord-session-id.mjs';

function printFindingSummary(record) {
  if (!record) return;
  const mustFix = record.findings.filter(isMustFixFinding).length;
  const preExistingCorrectness = record.findings.filter(
    (finding) =>
      finding.preExisting && finding.verdict === 'CONFIRMED' && finding.kind === 'correctness',
  ).length;
  console.log(
    `record-review: findings summary — must-fix: ${mustFix} / advisory: ${record.findings.length - mustFix}`,
  );
  console.log(
    `record-review: pre-existing correctness defects needing evidence-floor routing: ${preExistingCorrectness}`,
  );
}

// ── plan 3764: nudge the wiki decision at REVIEW-RECORD time, not at the land halt ────────
//
// Census (44 transcripts, 2026-08-17→09-06): 38 of 38 real WIKI_CHECKPOINT land halts fired
// because no session recorded the wiki decision before its first land call, even though ~79%
// of the same sessions DID record the code review first. Sessions have the "record the review,
// then land" habit because record-review.mjs already runs at that moment — so the cheapest fix
// is to have IT say the wiki decision is due too, right there, instead of leaving the session
// to discover it only at the halt.
//
// Given the branch's own diff facts and (if any) the current wiki record for HEAD, return the
// text to print — or null when there is nothing to say. Pure: no git, no fs, no console — the
// caller (printWikiDecisionNudge below) gathers the facts and prints the result. `needed`
// defaults to the shared predicate (`wikiCheckpointNeeded`, done-worktree-lib.mjs) — injectable
// so the drift test can prove this follows the injected predicate rather than a copy of
// `WIKI_SUBJECT_PATTERNS` (module-private there on purpose: one subject list, one owner).
export function wikiDecisionNudge({
  changedFiles,
  chainsChanged = false,
  marker,
  headSha,
  headPatchId = null,
  needed = wikiCheckpointNeeded,
  // The seed chains registry's path — a caller-supplied, REQUIRED param (no default, matching
  // isSeedOnlyDelta's own no-default contract): this function stays pure (no git, no fs, no
  // coord-config load — see the header), so it cannot derive vetapp's seed root itself. The real
  // caller (printWikiDecisionNudge) builds it from `cfg.seedShardDir`, or passes `null` when the
  // repo configures none — every unit-test call passes it explicitly too. plan 3961 T2.7b
  // follow-up: the shared FALLBACK_SEED_SHARD_DIR constant (and the default this param used to
  // read off it) is retired — a silently-defaulted vetapp literal here was dead weight once every
  // production caller threads its own configured (or explicitly null) value.
  chainsPath,
}) {
  if (!needed(changedFiles, chainsChanged)) return null;
  // Same identity rule the marker machinery already uses elsewhere (sha, or — across a pure
  // rebase — the plan-2743 range patch-id): a marker recorded for a DIFFERENT tip is not "wiki
  // decision made for THIS diff", so it must not silence the nudge.
  const recorded = marker && markerIdentityMatch(marker.sha, marker.patchId, headSha, headPatchId);
  if (recorded) {
    return `wiki decision: ${marker.decision} @ ${String(marker.sha).slice(0, 7)} (recorded)`;
  }
  const matched = wikiMatchedNudgePaths(changedFiles, chainsChanged, chainsPath, needed);
  const pathsText = matched.length ? matched.join(', ') : '(chains.json)';
  return (
    `⚠ wiki decision due before landing — this branch touches a wiki-owned subject\n` +
    `  (${pathsText}) and no current wiki decision record exists on coord/reviews.\n` +
    `  The land will halt at WIKI_CHECKPOINT (exit 26) until one does. Record the wiki decision now:\n` +
    `    fold durable learning into the subject's wiki/ page, bump \`updated:\`, add a wiki/log.md line, then\n` +
    `    node scripts/wiki-commit.mjs <pages…> -m "chore(wiki): …"     (from inside this worktree)\n` +
    `    node scripts/record-wiki.mjs WROTE "<pages>"\n` +
    `  or, if the plan taught the wiki nothing durable:\n` +
    `    node scripts/record-wiki.mjs SKIP "<why>"`
  );
}

// Which of the changed paths actually trip the checkpoint — for the nudge's own display only.
// Deliberately does NOT read WIKI_SUBJECT_PATTERNS (module-private): it re-asks the same
// injected `needed` predicate ONE FILE AT A TIME, so "which paths matched" is derived from the
// one shared predicate rather than a second, driftable copy of the pattern list. `chainsChanged`
// has no single path of its own (it is a caller-computed flag, not a pattern match) — when it is
// the reason the nudge fired, `chainsPath` (the caller-built display string) is named explicitly
// instead. Capped at 3 (the plan's own display budget) so a huge diff doesn't produce an
// unreadable line.
function wikiMatchedNudgePaths(changedFiles, chainsChanged, chainsPath, needed) {
  const files = Array.isArray(changedFiles) ? changedFiles : [];
  const matched = [];
  if (chainsChanged) matched.push(chainsPath);
  for (const f of files) {
    if (matched.length >= 3) break;
    if (matched.includes(f)) continue;
    if (needed([f], false)) matched.push(f);
  }
  return matched.slice(0, 3);
}

function printWikiDecisionNudge(args) {
  try {
    printWikiDecisionNudgeOrThrow(args);
  } catch {
    // advisory — say nothing rather than crash the command
  }
}

function printLiveCheckNudge({ MAIN, slug, cfg, sha }) {
  try {
    if (!seams?.handoffLiveCheckLine) return;
    const base = git(['merge-base', PATCH_ID_FETCH_REF, sha]).trim();
    if (!base) return;
    const changedFiles = changedPaths(git, [`${base}..${sha}`]);
    const wtPath = git(['rev-parse', '--show-toplevel']).trim();
    const line = seams.handoffLiveCheckLine({
      MAIN,
      cfg,
      slug,
      wtPath,
      changedPaths: changedFiles,
      headSha: sha,
      tool: 'record-review',
    });
    // A bare one-liner was missed on three local lands after plan 4884; frame it so it stands out (plan 5097).
    if (line) {
      const rule = '='.repeat(72);
      console.error(`\n${rule}\nLIVE CHECK NOT DONE FOR THIS LAND\n${line}\n${rule}\n`);
    }
  } catch (e) {
    // advisory — never crash the command, but say why the nudge is missing (plan 5097)
    console.error(`live-check nudge: could not compute the nudge: ${e?.message ?? e}`);
  }
}

function printWikiDecisionNudgeOrThrow({ MAIN, slug, cfg, sha, headPatchId }) {
  let changedFiles;
  try {
    const base = git(['merge-base', PATCH_ID_FETCH_REF, sha]).trim();
    if (!base) return;
    changedFiles = changedPaths(git, [`${base}..${sha}`]);
  } catch {
    return; // no origin / no merge-base — advisory, fails open
  }
  // seedShardDir is the coord-config value (cfg.seedShardDir), never a literal — same posture as
  // done-worktree.mjs's own readShardGateViews. plan 3961 T2.7b follow-up: no fallback literal
  // any more (FALLBACK_SEED_SHARD_DIR is retired) — a repo that configures no seed shard dir has
  // no chains registry to speak of, so the chains-path / seed-only logic is skipped outright
  // (null chainsPath, chainsChanged stays false) instead of silently guessing vetapp's root for
  // it. Built via template literal when seedShardDir IS configured, never a quoted
  // seed-directory string in THIS file's own source, so the seed-io-seam guard reads it as a
  // display string, not an open.
  const chainsPath = cfg.seedShardDir ? `${cfg.seedShardDir}/chains.json` : null;
  const chainsChanged = chainsPath !== null && changedFiles.includes(chainsPath);

  if (!wikiCheckpointNeeded(changedFiles, chainsChanged)) return;
  let marker = null;
  try {
    const { record } = readReviewRecord('.', reviewSubjectId(slug), 'wiki');
    if (reviewRecordCurrent(record, familyKeyPatchId('.', sha, 'wiki')))
      marker = { decision: record.verdict, detail: record.detail, sha };
  } catch {
    marker = null; // best-effort — an unreadable record reads as "none recorded yet"
  }
  const text = wikiDecisionNudge({
    changedFiles,
    chainsChanged,
    marker,
    headSha: sha,
    headPatchId,
    chainsPath,
  });
  if (text) console.log(text);
}

// plan 2891 T2 (promoted to a module-level factory by plan 2942, so `dispositionMain` can get its
// OWN dedupe instance instead of sharing — or reimplementing — the one `main()` uses): a WARNING
// emitted at most once per invocation. Every warning keyed on this dedupe lives inside whatever
// closure coordWrite re-runs on each freshen-and-retry attempt — without it a contended write
// would repeat the same warning once per attempt. Keyed on the message itself, so a retry whose
// freshened view yields a genuinely DIFFERENT outcome still says so (that new line is the
// authoritative one — it is the last printed).
function makeWarnOnce() {
  const warned = new Set();
  return (msg) => {
    if (warned.has(msg)) return;
    warned.add(msg);
    console.error(msg);
  };
}

export function reviewStatsIdentityDecision(identity, recordedSha, statsFile) {
  if (!identity)
    return {
      warning: `record-review: WARNING: --review-stats ${statsFile} has no identity (legacy grace, plan 3507); proceeding.`,
    };
  if (identity.kind === 'copy-bundle') return {};
  if (!identity.endSha)
    return {
      warning: `record-review: WARNING: --review-stats ${statsFile} identity carries no endSha (legacy grace, plan 3507); proceeding.`,
    };
  if (sameCommitSha(identity.endSha, recordedSha)) return {};
  return {
    error: `record-review: --review-stats ${statsFile} identity endSha ${identity.endSha} does not match recorded sha ${recordedSha}.`,
  };
}

// Derived from the family table (review 2042 [3]) so a future verdict addition can't
// split record-review's own gate from the record store's verdict vocabulary.
const VALID = new Set(MARKER_FAMILIES.review.verdicts);

// plan 5742 R1/S13: the methods with no runner of ours, which this CLI records as SELF-ATTESTED.
// gpt-review has a runner (it writes its own record), so it is refused here by name.
const SELF_ATTESTED_METHODS = ['self-read', 'substitute', 'code-review'];
const RUNNER_METHOD = 'gpt-review';
const RUNNER_REFUSAL = 'the gpt-review runner records its own verdict; nothing to record by hand';
const REVIEW_REPIN_REFUSAL =
  'review records are keyed by the reviewable patch-id; no repin is needed';
const NO_PUSH_REFUSAL =
  'the review record store is remote by design, so --no-push has nothing to write locally; use --dry to preview the record';

export const DESC = {
  tool: 'record-review',
  scope: 'review',
  family: MARKER_FAMILIES.review,
  nothingHint: 'record a review first',
  repinRefusal: REVIEW_REPIN_REFUSAL,
};

// Advisory plan-existence probe for a `--plan <id>` disposition: does a plan file `<id>-*.md`
// exist under docs/superpowers/plans/ in MAIN's current plan view? Lenient by design — the
// AUTHORITATIVE check is the done-worktree findingsGate, which fetches origin first; here a miss
// only WARNS (a just-filed plan may not have reached this checkout yet), so a real plan id is never
// falsely rejected at disposition time. The tree→id match is the shared planIdInTree helper (same
// matcher the land check uses, so they can't drift). Returns true/false.
function planExistsAdvisory(MAIN, id) {
  const io = currentPlanIo(MAIN);
  return planIdInTree(io.list('docs/superpowers/plans', { recursive: true }).join('\n'), id);
}

// The writer stamp of a self-attested record. The coordination identity is best-effort: an
// ambiguous or malformed host identity leaves sessionId null rather than refusing the record.
function selfAttestedWriter() {
  let sessionId = null;
  try {
    sessionId = coordinationSessionId();
  } catch {
    sessionId = null;
  }
  return { kind: 'self-attested', sessionId };
}

// The method receipt's counts, from --review-stats (the /claude-review return or its `stats`
// sub-object: finders, verifierAgents, escalated) and the explicit --finders/--verifiers/
// --adjudicated flags, which win. Never the method: --review-method is required and is the only
// source of it. Counts are meaningful only for a fan-out method; for any other they are dropped
// with a warning. Returns { counts } (null when none) or { code } on a usage refusal.
function resolveCounts(argv, val, has, method, recordedSha) {
  const statsFile = val('--review-stats');
  const raw = {};
  let coverage = null;
  if (statsFile) {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(statsFile, 'utf8'));
    } catch (e) {
      console.error(
        `record-review: --review-stats ${statsFile} is not readable JSON: ${e.message}`,
      );
      return { code: 2 };
    }
    const identityDecision = reviewStatsIdentityDecision(
      parsed && typeof parsed === 'object' ? parsed.identity : null,
      recordedSha,
      statsFile,
    );
    if (identityDecision.warning) console.error(identityDecision.warning);
    if (identityDecision.error) {
      console.error(identityDecision.error);
      return { code: 2 };
    }
    coverage = parsed?.coverage ?? null;
    const stats = parsed && typeof parsed === 'object' && parsed.stats ? parsed.stats : parsed;
    if (stats && typeof stats === 'object') {
      raw.finders = stats.finders;
      raw.verifiers = stats.verifierAgents;
      raw.adjudicated = stats.escalated;
    }
  }
  const countFlags = ['--finders', '--verifiers', '--adjudicated'].filter((f) => has(f));
  if (has('--finders')) raw.finders = val('--finders');
  if (has('--verifiers')) raw.verifiers = val('--verifiers');
  if (has('--adjudicated')) raw.adjudicated = val('--adjudicated');
  if (!countFlags.length && !statsFile) return { counts: null, coverage };
  if (!REVIEW_FANOUT_METHODS.includes(method)) {
    console.error(
      `record-review: --review-method ${method} takes no counts — the finder/verifier/adjudicator ` +
        `counts you passed are IGNORED (they are meaningful only for a fan-out: ${REVIEW_FANOUT_METHODS.filter((m) => m !== RUNNER_METHOD).join(' | ')}).`,
    );
    return { counts: null, coverage };
  }
  // Non-negative integers only; anything else is dropped, as the marker provenance token did.
  const num = (v) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isInteger(n) && n >= 0 ? n : null;
  };
  const counts = {};
  for (const k of ['finders', 'verifiers', 'adjudicated']) {
    const n = num(raw[k]);
    if (n !== null) counts[k] = n;
  }
  return { counts: Object.keys(counts).length ? counts : null, coverage };
}

// The --findings file: an array, or an object carrying `findings: [...]`. { findings } | { code }.
function readFindingsFile(findingsFile) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(findingsFile, 'utf8'));
  } catch (e) {
    console.error(`record-review: --findings ${findingsFile} is not readable JSON: ${e.message}`);
    return { code: 2 };
  }
  const findings = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.findings)
      ? parsed.findings
      : null;
  if (!findings) {
    console.error(
      'record-review: --findings must be a JSON array of {file,line,summary,…} (or an object {findings:[…]}).',
    );
    return { code: 2 };
  }
  return { findings };
}

// The record id a slug names (S15: its plan id, or the whole slug for a batch-train), or null
// after printing the refusal.
function planIdForSlug(tool, slug) {
  const planId = reviewSubjectId(slug);
  if (!planId)
    console.error(
      `${tool}: the slug "${slug}" names no plan id (a review record is kept per plan: <id>-<name>, ` +
        `or per batch: batch-<name>).`,
    );
  return planId;
}

// One store read, with every fault reported as what it is (an unreachable origin is never "no
// record"). { record } (null when none) | { code }.
function readPlanRecord(tool, MAIN, planId) {
  try {
    return { record: readReviewRecord(MAIN, planId, 'review').record };
  } catch (e) {
    console.error(
      `${tool}: could not read the review record for plan ${planId} (${e.code || 'error'}): ${e.message}`,
    );
    return { code: 1 };
  }
}

export function main(argv = process.argv.slice(2), { seams: injectedSeams = null } = {}) {
  seams = injectedSeams ?? null;
  const sub = argv[0] || '';
  if (sub === 'disposition') return dispositionMain(argv.slice(1));
  // plan 5742 B1: the review family has nothing to repin; the shared flow prints the refusal.
  if (sub === 'repin') {
    console.error(`record-review repin: ${DESC.repinRefusal}`);
    return 2;
  }
  if (sub === '--help' || sub === '-h' || sub === 'help') {
    console.log(USAGE);
    return 0;
  }
  return verdictMain(argv);
}

// The self-attested verdict path (R1, S13). Every refusal is a usage error (exit 2) and runs
// before any write; a store fault is exit 1.
//
// plan 1769: deliberately NOT migrated to coord-git's shared parseFlags — unknown flags are
// tolerated anywhere in argv, as they always were on this land-gating tool.
function verdictMain(argv) {
  const verdict = (argv[0] || '').toUpperCase();
  const has = (name) => argv.includes(name);
  const val = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const refuse = (msg) => {
    console.error(`record-review: ${msg}`);
    return 2;
  };
  if (has('--carry-dispositions'))
    return refuse(
      '--carry-dispositions was retired by plan 4538; a review record keeps the dispositions you pass in --findings.',
    );
  if (!VALID.has(verdict)) {
    console.error(
      `record-review: first arg must be ${MARKER_FAMILIES.review.verdicts.join(' | ')}, disposition or repin (got "${argv[0] ?? ''}")\n${USAGE}`,
    );
    return 2;
  }
  if (has('--no-push')) return refuse(NO_PUSH_REFUSAL);
  const dry = has('--dry');

  // The method is REQUIRED and is never inferred from a stats file.
  const methodRaw = val('--review-method');
  const method = methodRaw ? canonicalReviewLane(methodRaw) : methodRaw;
  if (!method || method.startsWith('--'))
    return refuse(
      `--review-method is required: one of ${SELF_ATTESTED_METHODS.join(' | ')} (how the review ran).`,
    );
  if (method === 'claude-review')
    return refuse(
      'the claude-review workflow records its own verdict via node scripts/review-diff-scope.mjs finish; nothing to record by hand',
    );
  if (method === RUNNER_METHOD) return refuse(RUNNER_REFUSAL);
  if (!SELF_ATTESTED_METHODS.includes(method)) {
    const known = REVIEW_METHODS.includes(method)
      ? ' has a runner and'
      : ' is not a review method;';
    return refuse(
      `--review-method "${method}"${known} cannot be self-attested. Use one of ${SELF_ATTESTED_METHODS.join(' | ')}.`,
    );
  }

  // S13: a non-PASS verdict carries its findings in the same write.
  const findingsFile = val('--findings');
  let findings = [];
  if (findingsFile) {
    const read = readFindingsFile(findingsFile);
    if (read.code !== undefined) return read.code;
    findings = read.findings;
  } else if (verdict !== 'PASS') {
    return refuse(
      `${verdict} needs its findings: record-review ${verdict} --review-method ${method} --findings <file.json>. ` +
        'If the review found nothing, record PASS.',
    );
  }
  // S9: the verdict is computed from the findings; the caller's word must agree with it.
  const computed = computeReviewVerdict(findings);
  if (computed !== verdict)
    return refuse(
      `the findings compute ${computed}, not ${verdict} (${findings.length} finding(s), ` +
        `${findings.filter(isMustFixFinding).length} must-fix). Record ${computed}, or correct the findings.`,
    );

  const t = resolveRecordTarget(argv, 'record-review');
  if (t.code !== undefined) return t.code;
  const { slug, MAIN, cfg, sha } = t;
  const planId = planIdForSlug('record-review', slug);
  if (!planId) return 2;
  const counted = resolveCounts(argv, val, has, method, sha);
  if (counted.code !== undefined) return counted.code;

  // S8: the key, computed at the reviewed tip against a FRESH origin/master (a stale base would
  // swallow master's commits into the range).
  const fetched = fetchOriginBeforePatchId('.');
  if (fetched && fetched.ok === false)
    console.error(
      `record-review: WARNING — could not refresh ${PATCH_ID_FETCH_REF} (${String(fetched.error || 'fetch failed').split('\n')[0]}); the key is computed against the local copy.`,
    );
  const patchId = reviewKeyPatchId('.', sha, { base: PATCH_ID_FETCH_REF });
  if (!patchId) {
    console.error(
      `record-review: cannot compute the review key for ${sha.slice(0, 9)} (no merge-base with ${PATCH_ID_FETCH_REF}?) — nothing recorded.`,
    );
    return 1;
  }
  let base = null;
  try {
    base = git(['merge-base', PATCH_ID_FETCH_REF, sha]).trim() || null;
  } catch {
    base = null;
  }

  const existing = readPlanRecord('record-review', MAIN, planId);
  if (existing.code !== undefined) return existing.code;
  const prior = existing.record;
  if (prior && prior.writer?.kind !== 'self-attested' && prior.patchId === patchId)
    console.error(
      `record-review: WARNING — replacing a ${prior.writer?.kind}-written ${prior.verdict} record ` +
        `for this same reviewed content (patch-id ${patchId.slice(0, 12)}) with a self-attested ${verdict}.`,
    );

  let record;
  try {
    record = buildReviewRecord({
      planId,
      family: 'review',
      patchId,
      base,
      tip: sha,
      findings,
      method: counted.counts ? { lane: method, counts: counted.counts } : { lane: method },
      coverage: counted.coverage ?? null,
      round: prior?.round ?? 1,
      writer: selfAttestedWriter(),
    });
  } catch (e) {
    return refuse(e.message);
  }
  // buildReviewRecord computes with the same rule on the normalized findings; a disagreement here
  // would be a store bug, and recording it anyway would store a verdict the caller did not give.
  if (record.verdict !== verdict)
    return refuse(`the findings compute ${record.verdict}, not ${verdict}.`);

  if (dry) {
    console.log(JSON.stringify(mergeReviewRecord(record, prior), null, 2));
    return 0;
  }
  try {
    const draft = record;
    const res = upsertReviewRecord(
      MAIN,
      planId,
      'review',
      (existing) =>
        mergeReviewRecord(draft, existing, {
          isAncestor: (a, b) => {
            try {
              git(['merge-base', '--is-ancestor', a, b]);
              return true;
            } catch {
              return false;
            }
          },
        }),
      {
        tool: 'record-review',
        message:
          `chore(review): record ${verdict} (self-attested ${method}) for ${slug} ` +
          `@ patch-id:${patchId.slice(0, 12)}`,
      },
    );
    record = res.record ?? record;
    console.log(
      `record-review: ${res.noop ? 'already recorded' : 'recorded'} ${record.verdict} for plan ${planId} ` +
        `(self-attested ${method}, ${record.findings.length} finding(s), round ${record.round}, ` +
        `tip ${sha.slice(0, 9)}, patch-id ${patchId === 'empty' ? 'empty' : patchId.slice(0, 12)})`,
    );
  } catch (e) {
    console.error(`record-review: the review record write failed — nothing recorded: ${e.message}`);
    return 1;
  }
  printFindingSummary(record);
  const headPatchId = rangePatchIdOnce('.', sha);
  printWikiDecisionNudge({ MAIN, slug, cfg, sha, headPatchId });
  printLiveCheckNudge({ MAIN, slug, cfg, sha });
  return 0;
}

// plan 1205 (on the review record since plan 5742 B1): disposition findings in the plan's review
// record — file a plan for one, mark it fixed in-diff,
// or consciously wave it (reason required), or reopen one (clear its disposition). Usage:
//   record-review disposition <key> (--plan <id> | --fixed | --wontfix "<reason>" | --reopen) [--slug <slug>]
// Parse the `disposition` argv into a list of {key, norm} items — `norm: null` means reopen.
// TWO input forms (plan 2595), both collapsing to ONE coord write:
//   - N keys sharing ONE disposition: `disposition k1 k2 k3 --fixed`. Bare keys go BEFORE the
//     first flag (after one, a bare token cannot be told from that flag's value, so the parser
//     refuses rather than guessing — see parseDispositionArgv). A key that must sit later takes
//     the explicit `--key <k>`, which is repeatable and accepted anywhere.
//   - `--batch <file>`: a JSON array of {key, kind, value?} for a HETEROGENEOUS set, which is what
//     a real review round is (some fixed, one wontfix, one deferred to a plan).
// Returns { code } on a usage refusal, else { items, batch }.
// `disposition`'s COMPLETE flag surface. Scoped to this subcommand only — the record verb's own
// flags (--findings / --review-stats / --review-method) are NOT accepted
// here, so pasting a record-verb invocation refuses instead of silently doing nothing.
const DISPOSITION_VALUE_FLAGS = new Set([
  '--key',
  '--plan',
  '--wontfix',
  '--batch',
  '--slug',
  '--observed',
]);
// plan 2942 review round 3: what each value flag needs, phrased for the operator. The parser's
// missing-value invariant reads this, so refusing EARLY (a parser invariant covering every value
// flag by construction) costs none of the specific, actionable guidance the per-flag downstream
// guards used to carry — the reason a generic "needs a value" would have been a regression.
const DISPOSITION_VALUE_HINTS = {
  '--key': 'a finding key, e.g. --key F1',
  '--plan': 'a plan id, e.g. --plan 1300',
  '--wontfix': 'a reason, e.g. --wontfix "cosmetic, low value"',
  '--batch': 'a file path, e.g. --batch .scratch/dispositions.json',
  '--slug': 'a worktree slug, e.g. --slug 1234-Coord-thing',
  '--observed': 'an observed-evidence pointer, e.g. --observed "wave-B b2 record-1095"',
};
const DISPOSITION_BOOL_FLAGS = new Set(['--fixed', '--reopen', '--dry', '--no-push']);
// The four that SAY WHAT HAPPENED to a finding — mutually exclusive, and the set --batch refuses
// alongside itself. Named once so the two guards can never disagree about what the four are.
const DISPOSITION_KIND_FLAGS = ['--fixed', '--plan', '--wontfix', '--reopen'];

// A flag's value must never itself be a flag: `--wontfix --no-push` is a MISSING reason, not a
// reason of "--no-push". Both the key-collecting parse and the value readers below route through
// this ONE predicate — maintained in two places, they would drift the day the rule changes.
const isFlagValue = (v) => Boolean(v) && !v.startsWith('--');

// Resolve argv into { keys } or a usage refusal.
//
// THE PARSE IS CLOSED, NOT BEST-EFFORT. Two rounds of review found the same failure class here
// from opposite directions, and both were silent:
//   - collecting only a CONTIGUOUS LEADING run of positionals silently DROPPED `F2` in
//     `disposition F1 --dry F2 --fixed`, leaving a finding open that the report called resolved;
//   - then treating any non-flag token as a key silently SWEPT one in: `disposition F1
//     --typo'd-flag F2 --fixed` dispositioned F2 as well, because the "unknown flag values fail
//     loudly at the no-such-key check" argument collapses precisely when the stray value IS a
//     real open key from the same round — which is the common case, since the operator is pasting
//     keys from one findings list. Silently RESOLVING an unnamed finding is worse than dropping
//     one: a dropped key still shows as open, a swept key does not.
// Neither is fixable by guessing better. So this parser refuses everything it cannot read
// unambiguously: an unknown flag, or a bare key that trails a flag (use `--key` for those). The
// only shapes that parse are the ones whose meaning is beyond doubt.
function parseDispositionArgv(argv) {
  const keys = [];
  const seenValueFlags = new Set();
  let seenFlag = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      // A bare key BEFORE any flag is unambiguous. After a flag it is not (it could be that
      // flag's value), so require the explicit form rather than guessing either way.
      if (seenFlag)
        return {
          code: usageErr(
            `bare key "${a}" appears after a flag, where it cannot be told from that flag's value. ` +
              `Put every key before the flags, or pass it as \`--key ${a}\`.`,
          ),
        };
      keys.push(a);
      continue;
    }
    seenFlag = true;
    if (DISPOSITION_BOOL_FLAGS.has(a)) continue;
    if (!DISPOSITION_VALUE_FLAGS.has(a))
      return {
        code: usageErr(
          `unrecognized flag "${a}". disposition takes: ` +
            `${[...DISPOSITION_VALUE_FLAGS, ...DISPOSITION_BOOL_FLAGS].sort().join(' ')}.`,
        ),
      };
    // plan 2942 review [fdb698]: a value flag given TWICE used to resolve silently to the FIRST
    // occurrence (`val` is `argv.indexOf(name)`), so `--observed wave-A --observed wave-B` stored
    // wave-A without a word — the same silent-misdisposition class every other guard in this
    // parser exists to close. `--key` is deliberately exempt: it is the documented repeatable
    // flag, and repeated KEYS already have their own duplicate guard in dispositionMain.
    if (a !== '--key') {
      if (seenValueFlags.has(a))
        return {
          code: usageErr(
            `${a} was given more than once; it takes a single value. Re-run with just the one you meant.`,
          ),
        };
      seenValueFlags.add(a);
    }
    const v = argv[i + 1];
    // plan 2942 review round 3: a PARSER INVARIANT, not a per-flag special case. Every flag in
    // DISPOSITION_VALUE_FLAGS takes a value by definition, so one arriving without a readable one
    // is malformed argv — and "skip it and hope a downstream guard notices" was only ever true for
    // some of them: `--key` had no guard at all (`disposition K1 --key --fixed` silently closed
    // ONE finding while the operator believed two were), and `--slug` fell back to auto-resolution
    // as though the flag had never been typed. Refusing here covers every current and future value
    // flag by construction, which is what round 2's `--key`-shaped patch could not do.
    if (!isFlagValue(v)) return { code: usageErr(`${a} needs ${DISPOSITION_VALUE_HINTS[a]}.`) };
    if (a === '--key') keys.push(v);
    i++; // consume the value so it is never mistaken for a key
  }
  return { keys };
}

function parseDispositionItems(argv, { has, flagVal }) {
  const parsedArgv = parseDispositionArgv(argv);
  if (parsedArgv.code !== undefined) return { code: parsedArgv.code };
  const { keys } = parsedArgv;
  // plan 2942 review [6990f3]: `--batch` with a missing/flag-shaped value used to fall THROUGH to
  // the shared-disposition form — `disposition F1 F2 --batch --fixed` quietly applied `--fixed` to
  // both positionals instead of refusing. Round 3 moved that refusal UP into the parser's
  // missing-value invariant (which covers every value flag), so by the time we get here a present
  // `--batch` always has a readable value; no second guard is needed and a dead one would only
  // invite the next reader to wonder which of the two is authoritative.
  const batchFile = flagVal('--batch');
  if (batchFile) {
    for (const f of DISPOSITION_KIND_FLAGS)
      if (has(f))
        return {
          code: usageErr(`--batch carries each finding's own disposition; drop ${f}.`),
        };
    // plan 2942: same reasoning — the observed-evidence pointer is a PER-ENTRY field on the batch
    // form (each entry's own "observed"), so a shared --observed flag would silently apply to
    // nothing rather than to a chosen entry.
    if (has('--observed'))
      return {
        code: usageErr(
          '--batch entries carry their own "observed" field; drop --observed (add it per-entry in the file).',
        ),
      };
    // Same reasoning as the flag check above, and the same failure mode as dropping a positional:
    // a key passed ALONGSIDE --batch is not in the batch file, so silently ignoring it leaves that
    // finding open while the operator believes the round is closed. Refuse instead.
    if (keys.length)
      return {
        code: usageErr(
          `--batch takes every key from the file; remove the extra key(s) ${keys.map((k) => `"${k}"`).join(', ')} (add them to ${batchFile} instead).`,
        ),
      };
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(batchFile, 'utf8'));
    } catch (e) {
      return { code: usageErr(`--batch ${batchFile} is not readable JSON: ${e.message}`) };
    }
    if (!Array.isArray(parsed) || parsed.length === 0)
      return { code: usageErr(`--batch ${batchFile} must be a non-empty JSON array.`) };
    const items = [];
    for (const [i, raw] of parsed.entries()) {
      const at = `--batch entry ${i}`;
      if (!raw || typeof raw !== 'object') return { code: usageErr(`${at} is not an object.`) };
      const key = String(raw.key || '').trim();
      if (!key) return { code: usageErr(`${at} has no "key".`) };
      const kind = String(raw.kind || '').trim();
      // plan 2942: an entry MAY carry its own observed-evidence pointer, but only for kind
      // "plan" — the same restriction the CLI flag form enforces below. Present-but-blank is a
      // refusal too (an operator who typed the field meant to supply a pointer).
      // plan 2942 review round 2 [null-observed]: ONLY an absent key is "omitted". An explicit
      // `"observed": null` is a value the operator wrote, and treating it as omitted is the same
      // guess-instead-of-refuse the type check below exists to kill — it silently downgrades a
      // deferral the author meant to mark observed.
      const hasObserved = raw.observed !== undefined;
      if (hasObserved && kind !== 'plan')
        return {
          code: usageErr(
            `${at} (key ${key}): "observed" applies only to kind "plan" (an observed-evidence pointer for a plan deferral) — drop it or set kind to "plan".`,
          ),
        };
      if (kind === 'reopen') {
        items.push({ key, norm: null });
        continue;
      }
      let observed;
      if (hasObserved) {
        // plan 2942 review [ac2624]/[338436]: VALIDATE the type, never coerce it. `String(false)`
        // is the truthy pointer `"false"` and `String({source:'live'})` is `"[object Object]"` —
        // both non-empty, so both SUPPRESS the evidence-floor warning and record a latent deferral
        // as if it carried observed evidence. That inverts the guard this whole plan exists to be.
        if (typeof raw.observed !== 'string')
          return {
            code: usageErr(
              `${at} (key ${key}): "observed" must be a string evidence pointer (got ${typeof raw.observed}).`,
            ),
          };
        observed = raw.observed.trim();
        if (!observed)
          return {
            code: usageErr(
              `${at} (key ${key}): "observed" is present but blank — supply an evidence pointer or omit the field.`,
            ),
          };
      }
      const norm = normalizeDisposition(dispositionForKind(kind, raw.value, observed));
      if (!norm)
        return {
          code: usageErr(
            `${at} (key ${key}): kind must be fixed | plan | wontfix | reopen, and plan/wontfix need a "value" (plan id / reason).`,
          ),
        };
      if (!planAnswerIdOk(norm))
        return { code: usageErr(`${at} (key ${key}): ${planIdRefusal(norm.planId)}`) };
      items.push({ key, norm });
    }
    return { items };
  }

  // Shared-disposition form — keys collected above, position-independently.
  if (keys.length === 0)
    return {
      code: usageErr(
        'usage: record-review disposition <key…> (--plan <id> | --fixed | --wontfix "<reason>" | --reopen) [--slug <slug>]\n' +
          '   or: record-review disposition --batch <file.json>   # [{key, kind, value?}, …], one coord write',
      ),
    };

  // EXACTLY ONE disposition per invocation. The chain below is first-match-wins, so two flags
  // used to resolve silently to whichever the chain tested first: `disposition F1 --plan 2600
  // --fixed` recorded "deferred to plan 2600" and dropped --fixed without a word. That is the
  // same silent-misdisposition class the argv parse was closed against, and --batch has refused
  // this exact combination since plan 2595 — the plain form simply never got the guard.
  const chosen = DISPOSITION_KIND_FLAGS.filter((f) => has(f));
  if (chosen.length > 1)
    return {
      code: usageErr(
        `${chosen.join(' and ')} were both given; a finding gets ONE disposition. Re-run with just the one you meant.`,
      ),
    };

  // plan 2942: --observed records the OBSERVED evidence for a --plan deferral — it is meaningless
  // (and refused) alongside --fixed/--wontfix/--reopen or with no disposition flag at all. Checked
  // BEFORE the --reopen shortcut below so `--observed --reopen` refuses rather than silently
  // dropping the pointer.
  if (has('--observed') && !has('--plan'))
    return {
      code: usageErr(
        '--observed records the OBSERVED evidence for a --plan deferral and applies only to --plan.',
      ),
    };

  // --reopen clears a finding's disposition (the supported way to undo a fixed/plan/wontfix — plan
  // 1205 review [0]; re-recording --findings PRESERVES dispositions, so it can't reopen).
  if (has('--reopen')) return { items: keys.map((key) => ({ key, norm: null })) };

  let disposition = null;
  if (has('--plan')) {
    // A value missing/empty/flag-shaped ("--observed --fixed" must not silently swallow --fixed,
    // which is exactly what NOT reading it via flagVal — the same predicate every other value
    // flag here uses — would risk).
    // plan 2942 review round 3: `.trim()` before the emptiness test, so a WHITESPACE-ONLY pointer
    // refuses here instead of surviving flagVal (non-empty, not flag-shaped), getting trimmed away
    // by normalizeDisposition, and silently degrading to an unobserved deferral. The --batch path
    // already refused a blank; the two forms now agree.
    const observed = has('--observed') ? flagVal('--observed')?.trim() : undefined;
    if (has('--observed') && !observed)
      return {
        code: usageErr(
          '--observed needs an observed-evidence pointer, e.g. --observed "wave-B b2 record-1095".',
        ),
      };
    disposition = dispositionForKind('plan', flagVal('--plan'), observed);
  } else if (has('--fixed')) disposition = dispositionForKind('fixed');
  else if (has('--wontfix')) disposition = dispositionForKind('wontfix', flagVal('--wontfix'));
  if (!disposition)
    return {
      code: usageErr('choose one of --plan <id> | --fixed | --wontfix "<reason>" | --reopen.'),
    };
  const norm = normalizeDisposition(disposition);
  if (!norm)
    return {
      code: usageErr(
        disposition.type === 'plan'
          ? '--plan needs a plan id, e.g. --plan 1300.'
          : disposition.type === 'wontfix'
            ? '--wontfix needs a reason, e.g. --wontfix "cosmetic, low value".'
            : 'invalid disposition.',
      ),
    };
  if (!planAnswerIdOk(norm)) return { code: usageErr(planIdRefusal(norm.planId)) };
  return { items: keys.map((key) => ({ key, norm })) };
}

function usageErr(msg) {
  console.error(`record-review disposition: ${msg}`);
  return 2;
}

// plan 8478: `#5838` or `5838-Some-name` used to be stored as typed and then read as a plan that
// does not exist, which stops the land. Checked here and not in the shared normalizeDisposition,
// so no stored record changes meaning.
const planAnswerIdOk = (norm) => norm.type !== 'plan' || /^\d{3,}$/.test(norm.planId);
const planIdRefusal = (planId) =>
  `a plan answer takes the bare plan id, three or more digits, e.g. 1300 (got ${JSON.stringify(planId)}).`;

// One finding's disposition rendered for the log/commit subject. `short` drops the parenthetical
// detail (a wontfix reason can be a paragraph) — a multi-finding subject names N of these, and a
// commit subject is one line. Rendered by a FLAG rather than regex-stripping the long form
// afterwards, so the two forms cannot disagree about what the parenthetical was.
function describeDisposition(norm, { short = false } = {}) {
  if (!norm) return short ? 'reopened' : 'reopened (open)';
  if (norm.type === 'plan')
    // plan 2942: renders the greppable bracket form when an observed-evidence pointer rode along —
    // this is what puts it in the log line, the --dry preview, and the commit subject.
    // plan 2942 review [4d70b6]: the SHORT form carries it too. Dropping it there meant an N-arity
    // round (the shape plan 2595 made the default) reported and committed a bare `plan <id>` for
    // every finding, so the one surface an audit reads back — the commit subject — lost exactly
    // the evidence this plan exists to record. Length is not the reason to drop it: the subject is
    // already clamped by clampSubject, and the authoritative per-key detail is in the review
    // record the same write commits.
    return norm.observed
      ? `plan ${norm.planId} [observed: ${norm.observed}]`
      : `plan ${norm.planId}`;
  if (norm.type === 'wontfix') return short ? 'wontfix' : `wontfix (${norm.reason})`;
  return 'fixed';
}

// kind → the disposition shape normalizeDisposition expects. ONE mapping, shared by the --batch
// entry parser and the flag form, so a future 5th kind cannot be added to one and missed in the
// other (the two used to be separate ternaries over different sources). `observed` (plan 2942) is
// used only by the `plan` branch — an optional observed-evidence pointer.
function dispositionForKind(kind, value, observed) {
  if (kind === 'plan') return { type: 'plan', planId: value, ...(observed ? { observed } : {}) };
  if (kind === 'wontfix') return { type: 'wontfix', reason: value };
  return { type: kind };
}

// plan 4078 T3 (operator-pinned 2026-09-20 — warn, never deny): from review round 2 on, a
// `--fixed` disposition on a finding tagged `preExisting: true` or `blocksLand: false` is the
// split-rule violation `docs/coord/review.md` § Disposition policy Step 0 calls out explicitly.
// One line per key — never refuses the write. The round is the review record's own `round`.
function optionalFixedAtLaterRoundWarning(key, round) {
  return (
    `record-review disposition: WARNING — ${key} is tagged preExisting/optional and is being ` +
    `marked --fixed at review round ${round} (>= 2). docs/coord/review.md § ` +
    `Disposition policy Step 0: from round 2 on, an optional finding defaults to --plan / a ` +
    `debt-list line / --wontfix, not --fixed (plan 4078 T3; the split rule, ` +
    `docs/coord/review.md § The calibration ladder). Recording anyway (warn-only).`
  );
}

// plan 8478: at most this many keys are named in one warning; the rest are counted (plan 2942
// review [87257f]).
const WARN_KEY_SAMPLE = 5;
function nameKeys(keys) {
  const shown = keys.slice(0, WARN_KEY_SAMPLE).join(', ');
  return keys.length > WARN_KEY_SAMPLE
    ? `${shown} (+${keys.length - WARN_KEY_SAMPLE} more, ${keys.length} total)`
    : shown;
}

// plan 8478: has any of a finding's files changed between the reviewed commit and the working copy,
// uncommitted edits included? true | false, or null when it cannot be read: no reviewed commit, a
// commit this clone lacks, or none of the files in it. The existence check comes first because git
// reports a path it does not know as unchanged. Memoized, so a lease retry repeats no git call.
function makeFileChangedReader() {
  const memo = new Map();
  const quiet = { stdio: ['ignore', 'pipe', 'ignore'] };
  const inCommit = (tip, file) => {
    try {
      git(['cat-file', '-e', `${tip}:${file}`], quiet);
      return true;
    } catch {
      return false;
    }
  };
  const read = (tip, files) => {
    const known = tip ? files.filter((file) => inCommit(tip, file)) : [];
    if (!known.length) return null;
    try {
      // top: the command may run in a subfolder; literal: a path can hold square brackets.
      const specs = known.map((file) => `:(top,literal)${file}`);
      return git(['diff', '--name-only', tip, '--', ...specs], quiet).trim() !== '';
    } catch {
      return null;
    }
  };
  return (tip, files) => {
    const key = JSON.stringify([tip, files]);
    if (!memo.has(key)) memo.set(key, read(tip, files));
    return memo.get(key);
  };
}

// plan 8478: the trace stored beside the answer of a must-fix finding closed by hand, or null for
// every other finding and answer. It holds no time: the write's own commit carries it, and a value
// that differs per run would make a repeated answer a new write.
function closureFor(record, finding, disposition, { head, fileChanged }) {
  const answer = disposition?.type;
  if (!finding || !isMustFixFinding(finding) || !['fixed', 'wontfix'].includes(answer)) return null;
  const closure = { answer, round: record.round, head };
  if (answer === 'wontfix') return closure;
  const files = [finding, ...(finding.copies ?? [])].map((f) => f.file);
  return { ...closure, fileChanged: fileChanged(record.tip, [...new Set(files)]) };
}

function dispositionFindingsByKey(record) {
  const byKey = new Map();
  for (const finding of record.findings) {
    byKey.set(finding.key, finding);
    for (const copy of finding.copies ?? []) byKey.set(copy.key, finding);
  }
  return byKey;
}

// The dispositions this invocation writes, resolved against `record` (the plan's review record as
// read, or as the store hands it to the update on the tip it lands on).
// Returns { items: [{ key, disposition, closure? }], unobservedKeys, optionalFixedKeys,
// unchangedFixedKeys, debtListKeys }. `trace` = { head, fileChanged } feeds closureFor.
//
// plan 2942 review [674d53]: re-applying the SAME plan deferral without --observed must not erase
// an evidence pointer already on record. An OMITTED pointer carries the prior forward, but only
// while the plan id is UNCHANGED: re-pointing a finding at a different plan is a new deferral whose
// old evidence may no longer apply, so it takes a fresh --observed (and warns without one).
function resolveDispositions(record, items, trace) {
  const byKey = dispositionFindingsByKey(record);
  const leads = new Set();
  const resolved = [];
  const unobservedKeys = [];
  const optionalFixedKeys = [];
  const unchangedFixedKeys = [];
  const debtListKeys = [];
  for (const { key, norm } of items) {
    let effective = norm;
    const finding = byKey.get(key);
    if (finding && leads.has(finding.key))
      throw Object.assign(new Error(`keys name the same finding ${finding.key}`), {
        code: 'DUPLICATE_FINDING',
      });
    if (finding) leads.add(finding.key);
    if (norm?.type === 'plan' && !norm.observed) {
      const prior = normalizeDisposition(finding?.disposition);
      if (prior?.type === 'plan' && prior.planId === norm.planId && prior.observed)
        effective = { ...norm, observed: prior.observed };
    }
    if (effective?.type === 'plan' && !effective.observed) unobservedKeys.push(key);
    // plan 4078 T3 (operator-pinned 2026-09-20, warn never deny): from round 2 on, a `--fixed`
    // disposition on a finding that is not must-fix (preExisting, or blocksLand false, or an
    // advisory verdict) is the split-rule violation docs/coord/review.md § Disposition policy
    // Step 0 calls out. isMustFixFinding is the ONE predicate for this axis.
    if (effective?.type === 'fixed' && Number(record?.round) >= 2 && finding) {
      if (!isMustFixFinding(finding)) optionalFixedKeys.push(key);
    }
    const closure = closureFor(record, finding, effective, trace);
    if (closure?.fileChanged === false) unchangedFixedKeys.push(key);
    if (closure && pointsAtDebtList(effective)) debtListKeys.push(key);
    resolved.push({ key, disposition: effective, ...(closure ? { closure } : {}) });
  }
  return {
    items: resolved,
    unobservedKeys,
    optionalFixedKeys,
    unchangedFixedKeys,
    debtListKeys,
  };
}

function dispositionMain(argv) {
  const has = (name) => argv.includes(name);
  const val = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  // A flag's value, but never another flag — the SAME predicate the key-collecting parse uses.
  const flagVal = (name) => {
    const v = val(name);
    return isFlagValue(v) ? v : undefined;
  };

  const parsed = parseDispositionItems(argv, { has, flagVal });
  if (parsed.code !== undefined) return parsed.code;
  const { items } = parsed;

  // A key named twice in ONE invocation is a mistake, not a last-wins request: the two entries
  // would silently disagree about the same finding. Refuse before touching anything.
  const dupes = items.map((it) => it.key).filter((k, i, a) => a.indexOf(k) !== i);
  if (dupes.length)
    return usageErr(`key(s) repeated in one invocation: ${[...new Set(dupes)].join(', ')}.`);
  if (has('--no-push')) return usageErr(NO_PUSH_REFUSAL);

  // plan 2942: the evidence-floor WARN, deduped per invocation (the update below may re-run the
  // resolution on a lease retry, and the message must still print at most once).
  const warnOnce = makeWarnOnce();
  const warnUnobserved = (keys) => {
    if (!keys.length) return;
    warnOnce(
      `record-review disposition: WARNING — ${nameKeys(keys)} deferred to a plan with no OBSERVED evidence pointer. ` +
        `The evidence floor (docs/coord/plan-lanes.md § The evidence floor) mints a plan only for wrongness that was OBSERVED ` +
        `(wave output, live site, measured corpus run, operator report); latent finding → line, not plan — a domain edge case → a ` +
        `line in the project's domain debt ledger, everything else → a docs/handoff/infra-debt.md line. Recording anyway (warn-only). ` +
        `Supply the pointer with --observed "<wave/live/measured/operator ref>".`,
    );
  };
  const warnOptionalFixed = (keys, round) => {
    for (const key of keys) warnOnce(optionalFixedAtLaterRoundWarning(key, round));
  };
  // plan 8478: both warn, neither denies.
  const warnUnchangedFixed = (keys) => {
    if (!keys.length) return;
    warnOnce(
      `record-review disposition: WARNING — ${nameKeys(keys)} marked --fixed, but the file the finding names is unchanged since the reviewed commit. ` +
        `That is fine when the fix is in another file or was already in the reviewed commit. If you fix it after this, mark it --fixed again. ` +
        `Recording anyway (warn-only).`,
    );
  };
  const warnDebtList = (keys) => {
    if (!keys.length) return;
    warnOnce(
      `record-review disposition: WARNING — ${nameKeys(keys)} closed --wontfix with a pointer to a debt list, but a must-fix finding counts as introduced by this change. ` +
        `Check against the base branch that the change makes nothing worse than before, and say in the reason how you checked. ` +
        `Recording anyway (warn-only).`,
    );
  };
  const warnAll = (r, record) => {
    warnUnobserved(r.unobservedKeys);
    warnOptionalFixed(r.optionalFixedKeys, record.round);
    warnUnchangedFixed(r.unchangedFixedKeys);
    warnDebtList(r.debtListKeys);
  };

  const dry = has('--dry');
  const t = resolveRecordTarget(argv, 'record-review disposition');
  if (t.code !== undefined) return t.code;
  const { slug, MAIN } = t;
  const trace = { head: t.sha, fileChanged: makeFileChangedReader() };
  const planId = planIdForSlug('record-review disposition', slug);
  if (!planId) return 2;

  // ONE renderer for the log line, the --dry preview and the commit subject, so a preview can
  // never describe something different from what is committed. Rendered from the REQUESTED
  // dispositions (plan 2942 review round 3): they are the one thing stable across a lease retry.
  const dispDesc =
    items.length === 1
      ? `${items[0].key} → ${describeDisposition(items[0].norm)}`
      : `${items.length} findings (${items.map((it) => `${it.key}→${describeDisposition(it.norm, { short: true })}`).join(', ')})`;

  const read = readPlanRecord('record-review disposition', MAIN, planId);
  if (read.code !== undefined) return read.code;
  const record = read.record;
  const noRecordMsg = () =>
    `record-review disposition: no review record for plan ${planId} ("${slug}"). Record the review first ` +
    '(the gpt-review runner writes one; for the other methods: record-review <NITS|BUGS-FOUND> --review-method <method> --findings <json>).';
  if (!record) {
    console.error(noRecordMsg());
    return 1;
  }
  // ALL-OR-NOTHING (plan 2595): every key is checked against the record BEFORE anything is
  // written, so a typo in the 7th key of a batch cannot leave the first six applied.
  const known = dispositionFindingsByKey(record);
  const missing = items.map((it) => it.key).filter((k) => !known.has(k));
  if (missing.length) {
    console.error(
      `record-review disposition: no finding with key ${missing.map((k) => `"${k}"`).join(', ')} ` +
        `in plan ${planId}'s review record. Recorded keys: ${[...known.keys()].join(', ') || '(none)'}. Nothing was applied.`,
    );
    return 1;
  }
  let preview;
  try {
    preview = resolveDispositions(record, items, trace);
  } catch (e) {
    if (e?.code === 'DUPLICATE_FINDING') return usageErr(e.message);
    throw e;
  }
  // The plan-existence probe is advisory and memoized per id.
  const planWarned = new Set();
  for (const { norm } of items) {
    if (norm?.type !== 'plan' || planWarned.has(norm.planId)) continue;
    planWarned.add(norm.planId);
    if (!planExistsAdvisory(MAIN, norm.planId))
      console.error(
        `record-review disposition: WARNING — plan ${norm.planId} not found under docs/superpowers/plans/ on local/origin master. ` +
          `Recording anyway; the land's findingsGate re-validates against a fresh origin/master and HALTS if it is genuinely missing.`,
      );
  }

  if (dry) {
    warnAll(preview, record);
    console.log(
      `[dry] record-review disposition: would set ${dispDesc} in plan ${planId}'s review record` +
        (items.length === 1 ? '' : ` (${items.length} findings, ONE write)`),
    );
    return 0;
  }

  // "Still open" = findings the LAND gate would still block on: the SAME findingBlocksLand
  // predicate findingsGate uses (plan 3623 item 5), with the advisory plan probe memoized per id.
  const openCount = (rec) => {
    const planCache = new Map();
    const planExistsCached = (id) => {
      if (!planCache.has(id)) planCache.set(id, planExistsAdvisory(MAIN, id));
      return planCache.get(id);
    };
    return rec.findings.filter((f) => findingBlocksLand(f, planExistsCached)).length;
  };

  let res;
  try {
    // The resolution re-runs on the record the write lands on, so a lease retry never applies a
    // carry-forward decided against an older copy.
    res = updateReviewRecord(
      MAIN,
      planId,
      'review',
      (current) => {
        const r = resolveDispositions(current, items, trace);
        warnAll(r, current);
        return applyDispositions(current, r.items);
      },
      {
        tool: 'record-review',
        // The subject keeps the literal word "disposition" for EVERY arity (the coord-write cost
        // measurement classifies on it) and clamps only the description, never the slug.
        message: `chore(review): disposition ${clampSubject(dispDesc)} for ${slug}`,
      },
    );
  } catch (e) {
    if (e?.code === 'DUPLICATE_FINDING') return usageErr(e.message);
    if (e?.code === 'NO_RECORD') {
      console.error(noRecordMsg());
      return 1;
    }
    if (e?.code === 'UNKNOWN_KEY') {
      // A key that resolved above stopped matching on the tip the write landed on (the record was
      // replaced in between). Nothing was written.
      console.error(
        `record-review disposition: ${e.message}. The record changed while writing; nothing was applied — re-check the keys and re-run.`,
      );
      return 1;
    }
    console.error(`record-review disposition: the write failed — nothing applied: ${e.message}`);
    return 1;
  }
  const what = items.length === 1 ? dispDesc : `${dispDesc} — ONE write`;
  if (res.noop || !res.record) {
    console.log(
      `record-review disposition: ${what} already recorded in plan ${planId}'s review record (no change)`,
    );
    return 0;
  }
  const open = openCount(res.record);
  console.log(
    `record-review disposition: ${what} in plan ${planId}'s review record` +
      ` (${open} finding${open === 1 ? '' : 's'} still open)`,
  );
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    process.exit(main());
  } catch (e) {
    console.error('record-review:', e.message);
    process.exit(1);
  }
}
