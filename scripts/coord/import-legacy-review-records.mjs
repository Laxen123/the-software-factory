// scripts/coord/import-legacy-review-records.mjs (plan 5742 B1, S11 + S14): the one-shot, idempotent
// import of each in-flight plan's NEWEST legacy code-review marker (`Review: <VERDICT>[:detail] @
// <sha>` in a docs/handoff/sessions entry) plus its findings sidecar (`<entry>.findings.json`) into
// a review record on `refs/heads/coord/reviews`.
//
// In-flight = every `worktree-<slug>` branch on origin whose slug starts with a plan id. Session
// entries are read from `origin/master` through `git show`, never a working tree.
//
// Skips (one line each, never an error): no entry or marker, no-findings-sidecar (S14: a NITS or
// BUGS-FOUND marker without findings), verdict-mismatch (the verdict the findings compute differs
// from the marker's), unreachable-sha, patch-id-uncomputable, invalid-findings, record-exists.
// Exit 0 unless a fetch or write fault happened (exit 1).
//
// Usage: node scripts/import-legacy-review-records.mjs [--repo <dir>] [--slug <slug>]... [--family review|wiki|conclusion|liveCheck] [--dry]
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { hasLiveCheckPaths } from './reviewable-paths.mjs';
import { git, treeReaderAt } from './coord-git.mjs';
import { ioFromReader } from './tree-io.mjs';
import { findSessionEntryChain } from './record-marker-cli.mjs';
import {
  MARKER_FAMILIES,
  parseMarkerAny,
  markerLineOf,
  findingsSidecarPath,
  parseFindingsRecord,
  sameCommitSha,
  normalizeMarkerPatchId,
  sessionEntryOwnerSlug,
} from './review-markers.mjs';
import {
  reviewKeyPatchId,
  familyKeyPatchId,
  reviewRecordCurrent,
  buildReviewRecord,
  readReviewRecord,
  upsertReviewRecord,
  reviewSubjectId,
} from './review-record-store.mjs';

const TOOL = 'import-legacy-review-records';
const BASE = 'origin/master';
const REVIEW = MARKER_FAMILIES.review;

// Expected-absence probes (`git show` of a sidecar that may not exist, `cat-file -e` of a sha that
// may be unreachable) print a git `fatal:` line. Capture git's stderr; the thrown error still
// carries it. The store's own reviews-ref fetch already captures its stderr.
const quietGit = (dir, args, opts = {}) =>
  git(dir, args, { ...opts, stdio: ['pipe', 'pipe', 'pipe'] });

// The legacy `record-review PASS` never rewrote the sidecar, so a sidecar can belong to an OLDER
// round than the marker. The legacy land honoured a sidecar only when its identity matched the
// marker: the sha (full-or-prefix, sameCommitSha) or the patch-id token.
function sidecarIsCurrent(sidecar, marker) {
  if (!sidecar) return false;
  if (sameCommitSha(sidecar.sha, marker.sha)) return true;
  const a = normalizeMarkerPatchId(sidecar.patchId);
  const b = normalizeMarkerPatchId(marker.patchId);
  return Boolean(a && b && a === b);
}

/** Pure: { lane, counts? } from a marker detail such as `gpt-review f=12 v=4 adj=1`. */
export function methodFromDetail(detail) {
  const tokens = String(detail ?? '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const lane = tokens[0] && !/^[a-z]+[=:]/i.test(tokens[0]) ? tokens[0] : 'unknown';
  const counts = {};
  for (const t of tokens) {
    const m = t.match(/^(f|v|adj)=(\d+)$/);
    if (m) counts[m[1]] = Number(m[2]);
  }
  return Object.keys(counts).length ? { lane, counts } : { lane };
}

function markerRound(content) {
  const line = markerLineOf(REVIEW, content);
  const m = line && line.match(/\breview-round:(\d+)\b/i);
  return m ? Number(m[1]) : null;
}

function lsRemoteSlugs(repo) {
  const out = git(repo, ['ls-remote', 'origin', 'refs/heads/worktree-*']);
  return (
    String(out)
      .split('\n')
      .map((l) => l.trim().split(/\s+/)[1])
      .filter(Boolean)
      .map((ref) => ref.replace(/^refs\/heads\/worktree-/, ''))
      // S15: plan-id slugs and batch-train slugs; anything else has no record to import into.
      .filter((slug) => reviewSubjectId(slug))
  );
}

function showOrNull(repo, path) {
  try {
    return quietGit(repo, ['show', `${BASE}:${path}`]);
  } catch (e) {
    if (
      /does not exist|exists on disk, but not in|bad object|unknown revision|path .* in/i.test(
        e?.message ?? '',
      )
    )
      return null;
    throw e;
  }
}

/**
 * Import one slug. Returns { status: 'imported'|'skipped', reason?, detail? }. Throws only on a
 * fetch or write fault.
 */
function importOne(repo, cfg, slug, { dry, family }) {
  const planId = reviewSubjectId(slug);
  const fam = MARKER_FAMILIES[family];
  const chain = findSessionEntryChain(repo, slug, cfg.paths, TOOL, { refs: [BASE] });
  if (!chain) return { status: 'skipped', reason: 'no-session-entry' };
  let path, content, marker;
  // Legacy lookup is import-only. Walk newest owned entries first; unreadable/contested entries
  // stop the walk rather than letting an older decision cross an ownership boundary.
  for (const [i, entry] of chain.entries.entries()) {
    if (typeof entry !== 'string') break;
    const text = showOrNull(repo, entry);
    if (text === null) break;
    const owner = sessionEntryOwnerSlug(text);
    if (owner !== slug && !(family === 'review' && i === 0 && !chain.anchored && owner === null))
      break;
    const parsed = parseMarkerAny(fam, text);
    if (parsed) {
      path = entry;
      content = text;
      marker = parsed;
      break;
    }
  }
  if (!marker) return { status: 'skipped', reason: `no-${family}-marker` };
  const verdict = marker[fam.resultField];

  const existing = readReviewRecord(repo, planId, family);
  if (existing.record) return { status: 'skipped', reason: 'record-exists' };

  const sidecarRaw = family === 'review' ? showOrNull(repo, findingsSidecarPath(path)) : null;
  const parsedSidecar = sidecarRaw ? parseFindingsRecord(sidecarRaw) : null;
  if (sidecarRaw && !parsedSidecar) return { status: 'skipped', reason: 'invalid-findings' };
  // A sidecar that is not current for the marker is ignored, as if absent.
  const sidecar = sidecarIsCurrent(parsedSidecar, marker) ? parsedSidecar : null;
  if (family === 'review' && !sidecar && marker.verdict !== 'PASS')
    return { status: 'skipped', reason: 'no-findings-sidecar' };

  git(repo, [
    'fetch',
    '-q',
    'origin',
    `+refs/heads/worktree-${slug}:refs/remotes/origin/worktree-${slug}`,
  ]);
  // The marker may carry a short sha; the record stores the full commit sha (plan 5742 S17 compares tips).
  let tipSha;
  try {
    tipSha = quietGit(repo, ['rev-parse', '--verify', '--quiet', `${marker.sha}^{commit}`]).trim();
  } catch {
    return { status: 'skipped', reason: 'unreachable-sha' };
  }
  if (!/^[0-9a-f]{40,64}$/.test(tipSha)) return { status: 'skipped', reason: 'unreachable-sha' };
  let patchId;
  try {
    patchId = familyKeyPatchId(repo, tipSha, family, { base: BASE });
    if (!patchId) return { status: 'skipped', reason: 'patch-id-uncomputable' };

    if (family !== 'review') {
      const branchTip = git(repo, ['rev-parse', `refs/remotes/origin/worktree-${slug}`]).trim();
      const currentKey = familyKeyPatchId(repo, branchTip, family, { base: BASE });
      if (!reviewRecordCurrent({ patchId }, currentKey))
        return { status: 'skipped', reason: 'stale-marker' };
    }
  } catch (e) {
    return { status: 'fault', detail: e?.message ?? String(e) };
  }
  let mergeBase = null;
  try {
    mergeBase = git(repo, ['merge-base', BASE, tipSha]).trim();
  } catch {
    return { status: 'skipped', reason: 'patch-id-uncomputable' };
  }
  let record;
  try {
    record = buildReviewRecord({
      planId,
      family,
      ...(family !== 'review' ? { verdict, detail: marker.detail ?? '' } : {}),
      patchId,
      base: mergeBase,
      tip: tipSha,
      findings: sidecar ? sidecar.findings : [],
      method: family === 'review' ? methodFromDetail(marker.detail) : { lane: 'legacy-import' },
      coverage: null,
      contentFingerprint: null,
      round: family === 'review' ? (markerRound(content) ?? sidecar?.rounds ?? 1) : 1,
      writer: { kind: 'imported', sessionId: null },
    });
  } catch (e) {
    if (e?.code === 'INVALID_RECORD')
      return { status: 'skipped', reason: 'invalid-findings', detail: e.message };
    throw e;
  }
  if (record.verdict !== verdict)
    return {
      status: 'skipped',
      reason: 'verdict-mismatch',
      detail: `marker ${marker.verdict}, findings compute ${record.verdict}`,
    };
  // Create-only inside the lease mutate: a record written since the check above wins (no overwrite).
  if (!dry) {
    let lost = false;
    upsertReviewRecord(
      repo,
      record.planId,
      record.family,
      (current) => {
        lost = Boolean(current);
        return current ? null : record;
      },
      { tool: TOOL },
    );
    if (lost) return { status: 'skipped', reason: 'record-exists' };
  }
  return { status: 'imported', detail: `${record.verdict} round ${record.round} @ ${marker.sha}` };
}

export function parseArgs(argv) {
  const out = { repo: process.cwd(), slugs: [], dry: false, family: 'review' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry') out.dry = true;
    else if (a === '--family') {
      out.family = argv[++i];
      if (!MARKER_FAMILIES[out.family]) throw new Error('unknown family ' + out.family);
    } else if (a === '--repo') out.repo = resolve(argv[++i] ?? '');
    else if (a === '--slug') out.slugs.push(argv[++i] ?? '');
    else throw new Error(`unknown argument ${a}`);
  }
  return out;
}

export function main(argv, { log = console.log, err = console.error } = {}) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    err(`${TOOL}: ${e.message}`);
    err(
      `usage: node scripts/import-legacy-review-records.mjs [--repo <dir>] [--slug <slug>]... [--family review|wiki|conclusion|liveCheck] [--dry]`,
    );
    return 1;
  }
  const { repo, dry, family } = args;
  if (family === 'liveCheck' && !hasLiveCheckPaths()) {
    err(
      'import-legacy-review-records: use node scripts/import-legacy-review-records.mjs --family liveCheck (project recipe paths not registered)',
    );
    return 2;
  }
  let fault = false;
  let slugs;
  try {
    git(repo, ['fetch', '-q', 'origin', '+refs/heads/master:refs/remotes/origin/master']);
    slugs = lsRemoteSlugs(repo);
  } catch (e) {
    err(`${TOOL}: fetch fault: ${e?.message ?? e}`);
    return 1;
  }
  if (args.slugs.length) slugs = slugs.filter((s) => args.slugs.includes(s));
  const cfg = ioFromReader(treeReaderAt(repo, BASE)).config();
  let imported = 0;
  let skipped = 0;
  for (const slug of slugs) {
    try {
      const r = importOne(repo, cfg, slug, { dry, family });
      if (r.status === 'fault') {
        fault = true;
        err(`${slug}: FAULT ${r.detail}`);
      } else if (r.status === 'imported') {
        imported++;
        log(`${slug}: ${dry ? 'would import' : 'imported'} ${r.detail}`);
      } else {
        skipped++;
        log(`${slug}: skipped (${r.reason}${r.detail ? `: ${r.detail}` : ''})`);
      }
    } catch (e) {
      fault = true;
      err(`${slug}: FAULT ${e?.code ? `[${e.code}] ` : ''}${e?.message ?? e}`);
    }
  }
  log(
    `${TOOL}: ${dry ? 'would import' : 'imported'} ${imported}, skipped ${skipped}${fault ? ', faults: yes' : ''}`,
  );
  return fault ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
