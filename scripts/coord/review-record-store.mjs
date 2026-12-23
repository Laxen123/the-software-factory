// scripts/coord/review-record-store.mjs (plan 5742, S1/S2/S7-S13): the ONE store of review
// records. One JSON record per (plan, marker family) on the branch-shaped coord ref
// `refs/heads/coord/reviews`, keyed by the patch-id of merge-base..tip over the family's paths,
// written through coordWrite's lease-retried, idempotent mutate.
//
// Tree layout (mirrors the plans ref's manifest-plus-records shape):
//
//   manifest.json                     { schemaVersion, records: { "<planId>/<family>": row } }
//   records/<planId>/<family>.json    the full record (pretty JSON + '\n')
//
// The manifest row (`{ patchId, verdict, round, writtenAt }`) and the record are written in the
// SAME commit, so a reader never sees one without the other.
//
// Contracts later steps rely on:
//   - review computes its verdict from findings; the other families attest a decision;
//   - finding keys are review-markers' findingKey(file, line, summary) (S10);
//   - advisory findings get the deferred-by-tag disposition at write time (S9);
//   - a malformed stored record is a FAULT, never read as absence;
//   - an absent ref counts as absent only when proven (fetch says missing AND ls-remote is empty).
import { hostname } from 'node:os';
import { coordRef } from './coord-refs.mjs';
import {
  git,
  gitWithLockRetry,
  errText,
  errSummary,
  lsRemoteTimed,
  treeReaderAt,
  coordWrite,
} from './coord-git.mjs';
import { rangePatchId, PATCH_ID_FETCH_REF } from './land-lib.mjs';
import {
  MARKER_FAMILIES,
  findingKey,
  normalizeFindingIdentity,
  normalizeFindingTags,
  normalizeDisposition,
  normalizeMarkerPatchId,
  hasPlanDecision,
  isMustFixFinding,
  autoDispositionAdvisoryFindings,
} from './review-markers.mjs';
import {
  isReviewablePath,
  isConclusionPath,
  isWikiPath,
  isLiveCheckPath,
} from './reviewable-paths.mjs';
import { normalizeConfig, loadCoordConfigAtOriginStrict } from './coord-config.mjs';
import { planIdOfRowSlug } from './board-lib.mjs';

// ── names ────────────────────────────────────────────────────────────────────────────────────
export const REVIEWS_BRANCH = 'coord/reviews';
export const REVIEWS_REF = coordRef('reviews');
const REVIEWS_TRACKING_REF = `refs/remotes/origin/${REVIEWS_BRANCH}`;
export const REVIEW_RECORD_SCHEMA_VERSION = 1;
// Families share storage and the canonical verdict vocabularies in MARKER_FAMILIES.
export const REVIEW_RECORD_FAMILIES = ['review', 'wiki', 'conclusion', 'liveCheck', 'acceptance'];
export const REVIEW_RECORD_WRITER_KINDS = ['runner', 'self-attested', 'imported'];
export const REVIEW_MANIFEST_PATH = 'manifest.json';

/** The record's path inside the reviews ref's tree. */
export function reviewRecordPath(planId, family = 'review') {
  return `records/${requirePlanId(planId)}/${requireFamily(family)}.json`;
}

function storeError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

// S15: a record is filed under its review SUBJECT: a plan id (3+ digits) or a whole batch-train
// slug (`batch-…`), so a batch keeps one record like it kept one session entry. The pattern is
// also the path-safety check for `records/<id>/…`: no `/`, no `..`.
const SUBJECT_ID_RX = /^[0-9]{3,}$|^batch-[a-z0-9._-]+$/i;
const SHA_RX = /^[0-9a-f]{7,64}$/;

const isSubjectId = (id) =>
  typeof id === 'string' && SUBJECT_ID_RX.test(id) && !id.includes('..') && !id.includes('/');

/**
 * S15: the ONE record-id rule every review-record reader and writer uses. A plan slug gives its
 * plan id (3+ leading digits, review-round-cap's planIdFromSlug rule); a batch-train slug
 * (`batch-…`) gives the whole slug; anything else has no record (null).
 */
export function reviewSubjectId(slug) {
  const value = String(slug ?? '').trim();
  if (/^batch-/i.test(value)) return isSubjectId(value) ? value : null;
  const planId = planIdOfRowSlug(value);
  return planId && planId.length >= 3 ? planId : null;
}

function requirePlanId(planId) {
  const id = String(planId ?? '').trim();
  if (!isSubjectId(id))
    throw storeError(
      'INVALID_RECORD',
      `review-record: planId must be a plan id of 3+ digits or a batch slug, got ${JSON.stringify(planId)}`,
    );
  return id;
}

function requireFamily(family) {
  if (!REVIEW_RECORD_FAMILIES.includes(family))
    throw storeError(
      'INVALID_RECORD',
      `review-record: family must be one of ${REVIEW_RECORD_FAMILIES.join(', ')}, got ${JSON.stringify(family)}`,
    );
  return family;
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const json = (v) => `${JSON.stringify(v, null, 2)}\n`;

function explicitDisposition(finding) {
  const disposition = finding?.disposition;
  return disposition?.type !== 'deferred-by-tag' ? disposition : null;
}

// plan 8478: an explicit answer and the trace of how it was given travel as ONE pair, always read
// off the same finding, so a carried answer never picks up another finding's `closure`.
function explicitAnswer(finding) {
  const disposition = explicitDisposition(finding);
  return disposition ? { disposition, closure: finding.closure } : null;
}

/** One same-key merge for runner and self-attested writes, called inside the CAS build.
 * Missing findings survive; explicit dispositions survive; advisory tags are re-derived.
 * A replay of an ancestor must not move the stored tip backwards.
 */
export function mergeReviewRecord(draft, existing, { isAncestor = () => false } = {}) {
  if (!existing || existing.patchId !== draft.patchId) return draft;
  const prior = new Map(existing.findings.map((f) => [f.key, f]));
  const claimedKeys = new Set(draft.findings.map((f) => f.key));
  const copyAnswers = new Map();
  const leadByCopyKey = new Map();
  for (const f of draft.findings) {
    for (const copy of f.copies ?? []) {
      claimedKeys.add(copy.key);
      leadByCopyKey.set(copy.key, f.key);
    }
  }
  for (const f of existing.findings) {
    const lead = leadByCopyKey.get(f.key);
    const answer = explicitAnswer(f);
    if (lead && answer && !copyAnswers.has(lead)) copyAnswers.set(lead, answer);
  }
  const findings = draft.findings.map((f) => {
    const answer = f.copies?.length
      ? (explicitAnswer(f) ?? explicitAnswer(prior.get(f.key)) ?? copyAnswers.get(f.key))
      : explicitAnswer(prior.get(f.key));
    // plan 6584: a noise mark is the draft's own; a stored mark never survives a redraft that lacks
    // it (the latest marking call declined it, or failed, and unmarked parks as before).
    return answer ? { ...f, ...answer } : f;
  });
  for (const f of existing.findings) {
    if (!claimedKeys.has(f.key)) {
      // The latest run did not see a carried finding. Its old marks no longer apply, and any
      // former copies that the draft now claims must resolve to the draft.
      const { noise, planDecision, copies, ...rest } = f;
      const remainingCopies = copies?.filter((copy) => !claimedKeys.has(copy.key));
      findings.push({
        ...rest,
        ...(remainingCopies?.length ? { copies: remainingCopies } : {}),
        disposition: f.disposition?.type === 'deferred-by-tag' ? null : f.disposition,
      });
    }
  }
  const keepTip = draft.tip !== existing.tip && isAncestor(draft.tip, existing.tip);
  const { verdict, ...fields } = draft;
  return buildReviewRecord({
    ...fields,
    ...(draft.family !== 'review' ? { verdict } : {}),
    findings,
    ...(keepTip ? { tip: existing.tip, base: existing.base } : {}),
  });
}

// ── key (S8) ─────────────────────────────────────────────────────────────────────────────────

/**
 * The record key: the patch-id of merge-base(base, tip)..tip over the reviewable paths only.
 * Returns a hex digest, the literal 'empty' (no reviewable path changed), or null (uncomputable).
 */
export function reviewKeyPatchId(dir, tip, { base } = {}) {
  return rangePatchId(dir, tip, base ?? PATCH_ID_FETCH_REF, { pathFilter: isReviewablePath });
}

// Writers, nudges and land readers share branch-tip + master policy scope.
// At land, policy is the snapshot's fetched master policy, not the merge-base config.
function familyKeyConfigs(dir, tip, { base = PATCH_ID_FETCH_REF, policy } = {}) {
  const configAt = (sha, fallback) => {
    try {
      return loadCoordConfigAtOriginStrict(dir, sha);
    } catch (e) {
      // Absent historical configs use committed policy (or defaults), never local disk.
      // Other git failures and malformed config remain key faults.
      if (!e.message?.startsWith('coord.config.json is absent at ')) throw e;
      return fallback;
    }
  };
  const baseConfig = policy ?? configAt(base, normalizeConfig({}));
  return [configAt(tip, baseConfig), baseConfig];
}

/** Family keys preserve the path scopes of the retired carry checks. */
export function familyKeyPatchId(dir, tip, family = 'review', { base, policy } = {}) {
  requireFamily(family);
  const configs = ['wiki', 'conclusion'].includes(family)
    ? familyKeyConfigs(dir, tip, { base, policy })
    : [];
  let keyTip = tip;
  if (family === 'liveCheck') {
    try {
      keyTip = git(dir, ['rev-parse', '--verify', `${tip}^{commit}`]).trim();
    } catch {
      return null;
    }
  }
  const predicates = {
    review: isReviewablePath,
    conclusion: (p) => isConclusionPath(p, configs),
    wiki: (p) => isWikiPath(p, configs),
    liveCheck: (p) => isLiveCheckPath(p, dir, keyTip),
    acceptance: () => true,
  };
  // rangePatchId returns null for Git/formatting failures; predicate faults must stay faults.
  let predicateError;
  const key = rangePatchId(dir, tip, base ?? PATCH_ID_FETCH_REF, {
    pathFilter: (path) => {
      try {
        return predicates[family](path);
      } catch (e) {
        predicateError = e;
        throw e;
      }
    },
  });
  if (predicateError) throw predicateError;
  return key;
}

// ── verdict (S9) ─────────────────────────────────────────────────────────────────────────────

/** BUGS-FOUND if any finding is must-fix, else NITS if any finding is recorded, else PASS. */
export function computeReviewVerdict(findings) {
  const list = Array.isArray(findings) ? findings : [];
  if (list.some((f) => isMustFixFinding(f))) return 'BUGS-FOUND';
  if (list.length) return 'NITS';
  return 'PASS';
}

const VERDICT_RULES = { review: computeReviewVerdict };

function verdictFor(family, findings) {
  const rule = VERDICT_RULES[family];
  if (!rule)
    throw storeError('INVALID_RECORD', `review-record: no verdict rule for family ${family}`);
  return rule(findings);
}

// ── findings (S10) ───────────────────────────────────────────────────────────────────────────

const optString = (v) => (typeof v === 'string' && v.trim() ? v : null);

function buildFinding(raw, index, writerKind) {
  if (!isPlainObject(raw))
    throw storeError('INVALID_RECORD', `review-record: finding ${index} is not an object`);
  const identity = normalizeFindingIdentity(raw);
  if (!identity)
    throw storeError(
      'INVALID_RECORD',
      `review-record: finding ${index} needs a non-empty file and summary`,
    );
  const { file, line, summary } = identity;
  let disposition = null;
  if (raw.disposition != null) {
    disposition = normalizeDisposition(raw.disposition);
    if (!disposition)
      throw storeError(
        'INVALID_RECORD',
        `review-record: finding ${index} (${file}) carries an invalid disposition ${JSON.stringify(raw.disposition)}`,
      );
  }
  return {
    key: findingKey(file, line, summary),
    file,
    line,
    summary,
    failure_scenario: optString(raw.failure_scenario),
    angle: optString(raw.angle),
    evidence: raw.evidence === undefined ? null : raw.evidence,
    verdict: optString(raw.verdict),
    kind: optString(raw.kind),
    ...normalizeFindingTags(raw),
    // plan 6584: the runner's noise mark (a docs/handoff/noise.md family slug). Optional and
    // omitted when absent, so a record without it is byte-identical to before; it is in no key and
    // no verdict, and only the parking step reads it.
    ...(optString(raw.noise) ? { noise: raw.noise.trim() } : {}),
    ...(writerKind === 'runner' && hasPlanDecision(raw) ? { planDecision: raw.planDecision } : {}),
    ...(writerKind === 'runner' && Object.hasOwn(raw, 'copies') ? { copies: raw.copies } : {}),
    disposition,
    // plan 8478: how a must-fix finding was closed by hand (record-review builds it). Beside the
    // answer, never inside it: an extra field in `disposition` makes the whole record invalid.
    // Dropped when it describes another answer. Last, so applyDispositions writes the same bytes.
    ...(isPlainObject(raw.closure) && raw.closure.answer === disposition?.type
      ? { closure: raw.closure }
      : {}),
  };
}

// ── build + validate (S2, S10, S12) ──────────────────────────────────────────────────────────

/**
 * Build a validated record. Review computes its verdict; other families pass their decision.
 * Finding keys are recomputed;
 * advisory findings with no disposition get deferred-by-tag. Throws (code INVALID_RECORD) on bad
 * input: missing planId, bad family, null patchId, bad writer.kind, duplicate finding keys.
 */
export function buildReviewRecord(input = {}) {
  if (!isPlainObject(input))
    throw storeError('INVALID_RECORD', 'review-record: buildReviewRecord takes one object');
  if ((input.family ?? 'review') === 'review' && 'verdict' in input)
    throw storeError(
      'INVALID_RECORD',
      'review-record: the verdict is computed from the findings; do not pass one',
    );
  const {
    planId,
    family = 'review',
    patchId,
    base = null,
    tip = null,
    findings = [],
    method,
    coverage = null,
    contentFingerprint = null,
    round = 1,
    writer,
    writtenAt = new Date().toISOString(),
  } = input;
  const id = requirePlanId(planId);
  requireFamily(family);
  const pid = normalizeMarkerPatchId(patchId);
  if (!pid)
    throw storeError(
      'INVALID_RECORD',
      `review-record: patchId must be a hex patch-id or 'empty', got ${JSON.stringify(patchId)} ` +
        '(an uncomputable key cannot be recorded)',
    );
  if (!Array.isArray(findings))
    throw storeError('INVALID_RECORD', 'review-record: findings must be an array');
  const built = findings.map((finding, index) => buildFinding(finding, index, writer?.kind));
  const seen = new Map();
  for (const f of built) {
    if (seen.has(f.key))
      throw storeError(
        'INVALID_RECORD',
        `review-record: duplicate finding key ${f.key} (${f.file}:${f.line ?? ''} "${f.summary}")`,
        { duplicateKey: f.key },
      );
    seen.set(f.key, f);
  }
  if (!isPlainObject(writer) || !REVIEW_RECORD_WRITER_KINDS.includes(writer.kind))
    throw storeError(
      'INVALID_RECORD',
      `review-record: writer.kind must be one of ${REVIEW_RECORD_WRITER_KINDS.join(', ')}, got ${JSON.stringify(writer?.kind)}`,
    );
  const withDispositions = autoDispositionAdvisoryFindings({ findings: built }).findings;
  const record = {
    schemaVersion: REVIEW_RECORD_SCHEMA_VERSION,
    planId: id,
    family,
    patchId: pid,
    base: base == null ? null : String(base).trim().toLowerCase(),
    tip: tip == null ? null : String(tip).trim().toLowerCase(),
    verdict: family === 'review' ? verdictFor(family, withDispositions) : input.verdict,
    ...(family !== 'review' ? { detail: input.detail ?? '' } : {}),
    ...(family === 'acceptance'
      ? {
          acceptanceLines: input.acceptanceLines,
          unplannedFiles: input.unplannedFiles,
          shardChangeCount: input.shardChangeCount,
        }
      : {}),
    method: method ?? null,
    coverage,
    contentFingerprint,
    round,
    writtenAt,
    writer: {
      kind: writer.kind,
      sessionId: writer.sessionId == null ? null : String(writer.sessionId),
      host: writer.host == null ? hostname() : String(writer.host),
    },
    findings: withDispositions,
  };
  const { ok, errors } = validateReviewRecord(record);
  if (!ok)
    throw storeError('INVALID_RECORD', `review-record: invalid record: ${errors.join('; ')}`, {
      errors,
    });
  return record;
}

const ACCEPTANCE_ANSWERS = ['met', 'not met', 'cannot tell from the branch'];

function validateAcceptanceRecord(rec, err) {
  if (rec.writer?.kind !== 'runner') err('acceptance records require a runner writer');
  if (rec.findings?.length) err('acceptance findings must be empty');
  if (!optString(rec.contentFingerprint))
    err('acceptance contentFingerprint must be a non-empty string');
  if (!Array.isArray(rec.acceptanceLines)) err('acceptanceLines must be an array');
  else {
    if (rec.verdict === 'NOTHING-TO-COMPARE' && rec.acceptanceLines.length)
      err('NOTHING-TO-COMPARE requires empty acceptanceLines');
    for (const [i, line] of rec.acceptanceLines.entries()) {
      if (
        !isPlainObject(line) ||
        !['label', 'planId', 'text', 'evidence'].every((field) => optString(line[field])) ||
        !ACCEPTANCE_ANSWERS.includes(line.answer)
      )
        err(
          `acceptanceLines[${i}] needs a label, planId, text, valid answer and non-empty evidence`,
        );
    }
  }
  if (!Array.isArray(rec.unplannedFiles)) err('unplannedFiles must be an array');
  else {
    for (const [i, file] of rec.unplannedFiles.entries())
      if (!isPlainObject(file) || !optString(file.path) || !optString(file.reading))
        err(`unplannedFiles[${i}] needs a path and reading`);
  }
  if (!Number.isSafeInteger(rec.shardChangeCount) || rec.shardChangeCount < 0)
    err('shardChangeCount must be a non-negative integer');
}

function validateFindingCopies(f, i, owners, err) {
  if (!Array.isArray(f.copies)) return err(`finding ${i} copies must be an array`);
  for (const [j, copy] of f.copies.entries()) {
    const identity = normalizeFindingIdentity(copy);
    if (
      !isPlainObject(copy) ||
      !identity ||
      copy.line !== identity.line ||
      !(copy.angle === null || typeof copy.angle === 'string') ||
      copy.key !== findingKey(identity.file, identity.line, identity.summary)
    ) {
      err(`finding ${i} copy ${j} needs an angle and valid finding identity and key`);
      continue;
    }
    if (owners.has(copy.key)) err(`copy key ${copy.key} is repeated`);
    owners.add(copy.key);
  }
}

/** Check a record's shape. Returns `{ ok, errors }`; never throws. */
export function validateReviewRecord(rec) {
  const errors = [];
  const err = (m) => errors.push(m);
  if (!isPlainObject(rec)) return { ok: false, errors: ['record is not an object'] };
  if (rec.schemaVersion !== REVIEW_RECORD_SCHEMA_VERSION)
    err(
      `schemaVersion must be ${REVIEW_RECORD_SCHEMA_VERSION}, got ${JSON.stringify(rec.schemaVersion)}`,
    );
  if (!isSubjectId(rec.planId))
    err(`planId must be a 3+ digit string or a batch slug, got ${JSON.stringify(rec.planId)}`);
  const familyOk = REVIEW_RECORD_FAMILIES.includes(rec.family);
  if (!familyOk) err(`family must be one of ${REVIEW_RECORD_FAMILIES.join(', ')}`);
  if (typeof rec.patchId !== 'string' || normalizeMarkerPatchId(rec.patchId) !== rec.patchId)
    err(`patchId must be a lowercase hex patch-id or 'empty', got ${JSON.stringify(rec.patchId)}`);
  for (const k of ['base', 'tip'])
    if (rec[k] !== null && !(typeof rec[k] === 'string' && SHA_RX.test(rec[k])))
      err(`${k} must be a commit sha or null`);
  if (!isPlainObject(rec.method) || typeof rec.method.lane !== 'string' || !rec.method.lane.trim())
    err('method must be an object with a non-empty lane (the method receipt)');
  if (rec.coverage !== null && !isPlainObject(rec.coverage))
    err('coverage must be an object (per angle) or null');
  if (rec.contentFingerprint !== null && typeof rec.contentFingerprint !== 'string')
    err('contentFingerprint must be a string or null');
  if (!Number.isSafeInteger(rec.round) || rec.round < 1) err('round must be a positive integer');
  if (typeof rec.writtenAt !== 'string' || Number.isNaN(Date.parse(rec.writtenAt)))
    err('writtenAt must be an ISO timestamp');
  if (!isPlainObject(rec.writer) || !REVIEW_RECORD_WRITER_KINDS.includes(rec.writer.kind))
    err(`writer.kind must be one of ${REVIEW_RECORD_WRITER_KINDS.join(', ')}`);
  else {
    if (rec.writer.sessionId !== null && typeof rec.writer.sessionId !== 'string')
      err('writer.sessionId must be a string or null');
    if (rec.writer.host !== null && typeof rec.writer.host !== 'string')
      err('writer.host must be a string or null');
  }
  if (!Array.isArray(rec.findings)) err('findings must be an array');
  else {
    const keys = new Set();
    const copyKeys = new Set();
    rec.findings.forEach((f, i) => {
      if (!isPlainObject(f)) return err(`finding ${i} is not an object`);
      const identity = normalizeFindingIdentity(f);
      if (!identity) return err(`finding ${i} needs a non-empty file and summary`);
      const want = findingKey(identity.file, identity.line, identity.summary);
      if (f.key !== want)
        err(`finding ${i} key ${JSON.stringify(f.key)} is not findingKey (${want})`);
      if (keys.has(f.key)) err(`finding ${i} duplicates key ${f.key}`);
      keys.add(f.key);
      if (typeof f.preExisting !== 'boolean' || typeof f.blocksLand !== 'boolean')
        err(`finding ${i} needs boolean preExisting and blocksLand tags`);
      if ('planDecision' in f) {
        if (rec.writer?.kind !== 'runner')
          err(`finding ${i} planDecision requires a runner writer`);
        if (!hasPlanDecision(f)) err(`finding ${i} has a malformed planDecision`);
      }
      if ('copies' in f) {
        if (rec.writer?.kind !== 'runner') err(`finding ${i} copies require a runner writer`);
        validateFindingCopies(f, i, copyKeys, err);
      }
      if (f.disposition !== null) {
        const norm = normalizeDisposition(f.disposition);
        if (!norm || JSON.stringify(norm) !== JSON.stringify(f.disposition))
          err(`finding ${i} carries an invalid disposition`);
      }
    });
    for (const key of copyKeys) if (keys.has(key)) err(`copy key ${key} is also a finding key`);
    if (rec.family === 'review' && errors.length === 0) {
      const want = verdictFor(rec.family, rec.findings);
      if (rec.verdict !== want)
        err(
          `verdict ${JSON.stringify(rec.verdict)} disagrees with its findings (computed ${want})`,
        );
    }
  }
  if (familyOk && rec.family !== 'review' && typeof rec.detail !== 'string')
    err('detail must be a string');
  if (familyOk && !MARKER_FAMILIES[rec.family]?.verdicts?.includes(rec.verdict))
    err(`verdict ${JSON.stringify(rec.verdict)} is not a ${rec.family} verdict`);
  if (rec.family === 'acceptance') validateAcceptanceRecord(rec, err);
  return { ok: errors.length === 0, errors };
}

// ── pure edits ───────────────────────────────────────────────────────────────────────────────

/**
 * Apply dispositions by finding key, all or nothing. `items` = [{ key, disposition, closure? }]
 * where the disposition is a normalized disposition or null (reopen). The finding's old `closure`
 * goes with its old answer; the item's takes its place, if it has one. An unknown key throws
 * UNKNOWN_KEY naming the record's keys. Pure: returns a new record.
 */
export function applyDispositions(record, items) {
  const findings = Array.isArray(record?.findings) ? record.findings : [];
  const known = new Map(findings.map((f) => [f.key, f.key]));
  for (const f of findings) for (const copy of f.copies ?? []) known.set(copy.key, f.key);
  const list = Array.isArray(items) ? items : [];
  const unknown = list.map((i) => i?.key).filter((k) => !known.has(k));
  if (unknown.length)
    throw storeError(
      'UNKNOWN_KEY',
      `review-record: no finding with key ${unknown.map((k) => JSON.stringify(k)).join(', ')}; ` +
        `the record's keys are ${[...known.keys()].join(', ') || '(none)'}`,
      { unknownKeys: unknown, knownKeys: [...known.keys()] },
    );
  const next = new Map();
  for (const { key, disposition, closure } of list) {
    const norm = disposition == null ? null : normalizeDisposition(disposition);
    if (disposition != null && !norm)
      throw storeError(
        'INVALID_DISPOSITION',
        `review-record: invalid disposition for ${key}: ${JSON.stringify(disposition)}`,
      );
    next.set(known.get(key), { disposition: norm, ...(closure ? { closure } : {}) });
  }
  return {
    ...record,
    findings: findings.map((f) => {
      if (!next.has(f.key)) return f;
      const { closure, ...rest } = f;
      return { ...rest, ...next.get(f.key) };
    }),
  };
}

/** Is `record` the review of the tree whose key is `patchId`? */
export function reviewRecordCurrent(record, patchId) {
  return Boolean(record && patchId && record.patchId === patchId);
}

// ── read ─────────────────────────────────────────────────────────────────────────────────────

// The reviews ref's tip, or null when the ref is PROVEN absent on origin. A fetch failure that is
// not proven absence throws (the plan-store-ref remoteTip pattern): an unreachable origin must
// never read as "no review recorded".
function reviewsTip(repoDir, { fetch = true, _git = git } = {}) {
  if (fetch === false) {
    const local = String(
      _git(repoDir, ['for-each-ref', '--format=%(objectname)', REVIEWS_TRACKING_REF]),
    ).trim();
    if (local) return local;
    let out;
    try {
      out = lsRemoteTimed(repoDir, REVIEWS_REF, { _git });
    } catch (cause) {
      throw storeError('FETCH_FAULT', 'review-record: reviews ref could not be checked', { cause });
    }
    if (String(out).trim())
      throw storeError('UNFETCHED_REF', `review-record: ${REVIEWS_REF} exists remotely; fetch it`);
    return null;
  }
  try {
    // stderr is captured, not inherited: an absent ref is expected until the first record lands,
    // and git's `fatal: couldn't find remote ref` must not reach the terminal. The thrown error
    // still carries the text, so absence is proven below and a real fault surfaces as FETCH_FAULT.
    gitWithLockRetry(
      repoDir,
      ['fetch', '--quiet', 'origin', `+${REVIEWS_REF}:${REVIEWS_TRACKING_REF}`],
      { _git, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    return String(
      _git(repoDir, ['rev-parse', '--verify', `${REVIEWS_TRACKING_REF}^{commit}`]),
    ).trim();
  } catch (cause) {
    let out;
    try {
      out = lsRemoteTimed(repoDir, REVIEWS_REF, { _git });
    } catch (probe) {
      throw storeError(
        'FETCH_FAULT',
        `review-record: reviews ref fetch and remote probe failed: ${errSummary(probe)}`,
        { cause, probe },
      );
    }
    if (!String(out).trim() && /couldn't find remote ref/i.test(errText(cause))) return null;
    throw storeError(
      'FETCH_FAULT',
      `review-record: reviews ref fetch failed: ${errSummary(cause)}`,
      {
        cause,
      },
    );
  }
}

function parseStoredRecord(text, path, planId, family) {
  let rec;
  try {
    rec = JSON.parse(text);
  } catch (cause) {
    throw storeError('MALFORMED_RECORD', `review-record: ${path} is not valid JSON`, { cause });
  }
  const { ok, errors } = validateReviewRecord(rec);
  if (!ok)
    throw storeError(
      'MALFORMED_RECORD',
      `review-record: ${path} is malformed: ${errors.join('; ')}`,
      {
        errors,
      },
    );
  if (rec.planId !== planId || rec.family !== family)
    throw storeError(
      'MALFORMED_RECORD',
      `review-record: ${path} names ${rec.planId}/${rec.family}, not ${planId}/${family}`,
    );
  return rec;
}

/**
 * Read one record. `{ record: null, refTip: null }` when the ref is proven absent,
 * `{ record: null, refTip }` when the ref exists without this record. Throws on a fetch fault
 * that is not proven absence, and on a malformed stored record (code MALFORMED_RECORD).
 */
export function readReviewRecord(
  repoDir,
  planId,
  family = 'review',
  { fetch = true, _git = git } = {},
) {
  const id = requirePlanId(planId);
  requireFamily(family);
  const refTip = reviewsTip(repoDir, { fetch, _git });
  if (!refTip) return { record: null, refTip: null };
  const path = reviewRecordPath(id, family);
  const text = treeReaderAt(repoDir, refTip, { _git }).read(path);
  if (text === null) return { record: null, refTip };
  return { record: parseStoredRecord(text, path, id, family), refTip };
}

// ── write ────────────────────────────────────────────────────────────────────────────────────

function upsertManifest(reader, record) {
  const raw = reader.read(REVIEW_MANIFEST_PATH);
  let manifest = { schemaVersion: REVIEW_RECORD_SCHEMA_VERSION, records: {} };
  if (raw !== null) {
    try {
      manifest = JSON.parse(raw);
    } catch (cause) {
      throw storeError('MALFORMED_RECORD', 'review-record: manifest.json is not valid JSON', {
        cause,
      });
    }
    if (!isPlainObject(manifest) || !isPlainObject(manifest.records))
      throw storeError('MALFORMED_RECORD', 'review-record: manifest.json has no records object');
  }
  const records = {
    ...manifest.records,
    [`${record.planId}/${record.family}`]: {
      patchId: record.patchId,
      verdict: record.verdict,
      round: record.round,
      writtenAt: record.writtenAt,
    },
  };
  const sorted = Object.fromEntries(
    Object.keys(records)
      .sort()
      .map((k) => [k, records[k]]),
  );
  return { ...manifest, schemaVersion: REVIEW_RECORD_SCHEMA_VERSION, records: sorted };
}

function requireValid(record) {
  const { ok, errors } = validateReviewRecord(record);
  if (!ok)
    throw storeError('INVALID_RECORD', `review-record: invalid record: ${errors.join('; ')}`, {
      errors,
    });
}

function recordChanges(reader, record) {
  return {
    [reviewRecordPath(record.planId, record.family)]: json(record),
    [REVIEW_MANIFEST_PATH]: json(upsertManifest(reader, record)),
  };
}

const defaultMessage = (r) =>
  `chore(review-record): ${r.planId}/${r.family} ${r.verdict} round ${r.round} @ patch-id:${r.patchId}`;

/**
 * Write (create or replace) one record plus its manifest row in one commit on the reviews ref.
 * Idempotent mutate, so a lease rejection re-runs it on the new tip. Returns coordWrite's result.
 */
export function writeReviewRecord(repoDir, record, { message, tool = 'review-record', _git } = {}) {
  requireValid(record);
  return coordWrite(repoDir, {
    ref: REVIEWS_BRANCH,
    preserveFormatting: true,
    message: message || defaultMessage(record),
    tool,
    mutate: (reader) => recordChanges(reader, record),
    ...(_git ? { _git } : {}),
  });
}

/**
 * Read-modify-write one stored record on the tip the write lands on. `fn(record)` returns the new
 * record, or null for a no-op. Throws NO_RECORD when there is no record to update. Re-run safe:
 * a lease retry calls `fn` again on the fresh record.
 */
export function updateReviewRecord(
  repoDir,
  planId,
  family,
  fn,
  { message, tool = 'review-record', _git } = {},
) {
  const id = requirePlanId(planId);
  requireFamily(family);
  if (typeof fn !== 'function')
    throw new Error('review-record: updateReviewRecord needs fn(record)');
  const path = reviewRecordPath(id, family);
  let last = null;
  const res = coordWrite(repoDir, {
    ref: REVIEWS_BRANCH,
    preserveFormatting: true,
    message: message || `chore(review-record): update ${id}/${family}`,
    tool,
    mutate: (reader) => {
      const text = reader.read(path);
      if (text === null)
        throw storeError(
          'NO_RECORD',
          `review-record: no ${family} record for plan ${id} to update`,
        );
      const current = parseStoredRecord(text, path, id, family);
      const next = fn(structuredClone(current));
      if (next == null) return {};
      requireValid(next);
      if (next.planId !== id || next.family !== family)
        throw storeError('INVALID_RECORD', `review-record: an update may not move ${id}/${family}`);
      last = next;
      return recordChanges(reader, next);
    },
    ...(_git ? { _git } : {}),
  });
  return last ? { ...res, record: last } : res;
}

/**
 * Create-or-replace one record from the record it actually replaces. `fn(existing, { malformed })`
 * gets the CURRENT stored record (a clone; null when there is none) on the tip the write lands on
 * and returns the new record, or null for a no-op. A lease retry re-reads and calls `fn` again, so
 * anything carried from `existing` (a sibling's dispositions) is carried from the record being
 * replaced, never from an earlier snapshot. A malformed stored record throws MALFORMED_RECORD,
 * unless `replaceMalformed` is set: then `fn` gets null plus `{ malformed: <the error> }` and its
 * record replaces the malformed one. Returns coordWrite's result plus `record` and `malformed`.
 */
export function upsertReviewRecord(
  repoDir,
  planId,
  family,
  fn,
  { message, tool = 'review-record', replaceMalformed = false, _git } = {},
) {
  const id = requirePlanId(planId);
  requireFamily(family);
  if (typeof fn !== 'function')
    throw new Error('review-record: upsertReviewRecord needs fn(existingOrNull)');
  const path = reviewRecordPath(id, family);
  let last = null;
  let malformed = null;
  const res = coordWrite(repoDir, {
    ref: REVIEWS_BRANCH,
    preserveFormatting: true,
    message: message || `chore(review-record): upsert ${id}/${family}`,
    tool,
    mutate: (reader) => {
      last = null;
      malformed = null;
      const text = reader.read(path);
      let current = null;
      if (text !== null) {
        try {
          current = parseStoredRecord(text, path, id, family);
        } catch (e) {
          if (!replaceMalformed || e?.code !== 'MALFORMED_RECORD') throw e;
          malformed = e;
        }
      }
      const next = fn(current ? structuredClone(current) : null, { malformed });
      if (next == null) return {};
      requireValid(next);
      if (next.planId !== id || next.family !== family)
        throw storeError('INVALID_RECORD', `review-record: an upsert may not move ${id}/${family}`);
      last = next;
      return recordChanges(reader, next);
    },
    ...(_git ? { _git } : {}),
  });
  return { ...res, record: last, malformed };
}
