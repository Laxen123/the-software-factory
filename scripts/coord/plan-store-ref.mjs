// Plan 5448: authoritative records, pinned virtual legacy paths, import and safe MAIN view.
// Source Markdown is stored verbatim. Policy and session/support documents remain on master.
import { createHash, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { performance } from 'node:perf_hooks';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  writeSync,
  renameSync,
  rmSync,
  rmdirSync,
  lstatSync,
  statSync,
} from 'node:fs';
import { dirname, join, resolve, relative, isAbsolute, sep } from 'node:path';
import {
  git,
  gitWithLockRetry,
  treeReaderAt,
  publishToRef,
  publishToMaster,
  coordWrite,
  lsRemoteTimed,
  errText,
  errSummary,
  boundedGit,
  boundedGitWithLockRetry,
  PUBLISH_TURN_WAIT_MS,
} from './coord-git.mjs';
import { PLANS_REF, coordRef } from './coord-refs.mjs';
import { acquireRefLease, releaseRefLease } from './ref-lease.mjs';
import { ioFromReader } from './tree-io.mjs';
import {
  RECORD_INDEX,
  RECORD_INDEX_VERSION,
  folderOf,
  parseRecordIndex,
  plansRootOf,
} from './plan-record-index.mjs';
import {
  fault,
  parse,
  isPlanStorePath,
  isPlanProjectionPath,
  mailReplyFolderFrom,
  viewFoldersFrom,
} from './plan-store-paths.mjs';
import { readPlanRecord, EPIC_NONE, EPIC_SLUG_RX } from './plan-record.mjs';
export { frozenProjectionFilter, isPlanStorePath } from './plan-store-paths.mjs';
import { claimedIdOfBasename } from './plan-id-index.mjs';
import {
  isMailCloseoutPhase,
  readFrontmatterScalar,
  readHeartbeatDays,
} from './build-index-lib.mjs';
import { parseArchiveNote } from './index-archive-row.mjs';
import { atomicWriteTextSync } from './atomic-write.mjs';
import { parseFlags } from './parse-flags.mjs';
import { boardViewIo, boardSourceRefspecs } from './board-view.mjs';
import { boardSessionMetadata } from './board-lib.mjs';
import { coordinationSessionId } from './coord-session-id.mjs';
import { renderStoredStatus } from './plan-body-state.mjs';
import { isPidAlive } from './kill-tree.mjs';
import { sleepSync } from './sync-sleep.mjs';

export { PLANS_REF } from './coord-refs.mjs';
export { RECORD_INDEX } from './plan-record-index.mjs';
const MANIFEST = 'manifest.json';
const BOARD = 'metadata/board.md';
const SESSIONS = 'metadata/board-sessions.json';
const VERSION = 1;
const IMPORT_CHECKPOINT_VERSION = 2;
const IMPORT_RECIPE_VERSION = 1;
const norm = (p) => String(p).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
const hash = (s) => createHash('sha256').update(s).digest('hex');
const json = (v) => `${JSON.stringify(v, null, 2)}\n`;
const order = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));
// Plan 5476 T0: opt-in phase timings for plan reads and writes. Off unless PLAN_STORE_TIMINGS=1
// or a tool's --timings flag called enablePlanStoreTimings(tool, { force: true }). Lines go to
// fd 2 only (JSON stdout consumers stay intact), one per finished phase:
//   [timings] phase=<name> ms=<wall> self=<wall minus timed children> caller=<parent phase> [k=v]
// and, at process exit, one `summary` line per phase plus a `phase=total` line for the run.
// Summing `self` over every line never double counts a nested phase.
const timings = { forced: false, tool: null, stack: [], totals: new Map(), hooked: false };
const timingsOn = () => timings.forced || process.env.PLAN_STORE_TIMINGS === '1';
const timingLine = (text) => {
  try {
    writeSync(2, `[timings] ${text}\n`);
  } catch {
    /* a closed stderr never fails the tool */
  }
};
// Plan 5484: shared .git ref-update races use plan 2471's classifier and retry defaults.
function fetchWithRaceRetry(repoDir, args, _git, target) {
  let attempt = 0;
  return gitWithLockRetry(repoDir, args, {
    _git: (dir, argv, opts) => {
      attempt += 1;
      if (attempt > 1 && timingsOn())
        timingLine(`retry phase=fetch target=${target} attempt=${attempt}`);
      return _git(dir, argv, opts);
    },
  });
}
function hookTimingsTotal() {
  if (timings.hooked) return;
  timings.hooked = true;
  process.on('exit', (code) => {
    for (const [phase, t] of [...timings.totals].sort(([a], [b]) => (a < b ? -1 : 1)))
      timingLine(
        `summary phase=${phase} count=${t.count} ms=${Math.round(t.ms)} self=${Math.round(t.self)}`,
      );
    timingLine(
      `phase=total ms=${Math.round(performance.now())} tool=${timings.tool || 'unknown'} exit=${code}`,
    );
  });
}
/** Turn timings on for this process (force) and name the tool the total line reports. */
export function enablePlanStoreTimings(tool, { force = false } = {}) {
  if (force) timings.forced = true;
  if (tool) timings.tool = tool;
  if (timingsOn()) hookTimingsTotal();
  return timingsOn();
}
/** Run a synchronous `fn` as one timed phase; a plain call when timings are off. */
export function timedPhase(phase, fn, detail = '') {
  if (!timingsOn()) return fn();
  hookTimingsTotal();
  const caller = timings.stack.at(-1)?.phase || timings.tool || 'top';
  const frame = { phase, child: 0 };
  timings.stack.push(frame);
  const started = performance.now();
  try {
    return fn();
  } finally {
    const ms = performance.now() - started;
    timings.stack.pop();
    const parent = timings.stack.at(-1);
    if (parent) parent.child += ms;
    const self = ms - frame.child;
    const t = timings.totals.get(phase) || { count: 0, ms: 0, self: 0 };
    t.count += 1;
    t.ms += ms;
    t.self += self;
    timings.totals.set(phase, t);
    timingLine(
      `phase=${phase} ms=${Math.round(ms)} self=${Math.round(self)} caller=${caller}${detail ? ` ${detail}` : ''}`,
    );
  }
}
const fullRef = (ref = PLANS_REF) => (ref.startsWith('refs/heads/') ? ref : `refs/heads/${ref}`);
const branch = (ref) => fullRef(ref).slice('refs/heads/'.length);
const tracking = (ref) => `refs/remotes/origin/${branch(ref)}`;
function requirePublished(result) {
  if (!result.ok)
    throw fault(
      'publication-refused',
      `plans publication refused: ${result.refused || result.conflict?.join(', ') || 'unknown reason'}`,
      { result },
    );
  return result;
}
function pin(repoDir, ref, _git) {
  try {
    return String(_git(repoDir, ['rev-parse', '--verify', `${ref}^{commit}`])).trim();
  } catch (cause) {
    throw fault('ref-unavailable', `cannot pin ${ref}`, { cause });
  }
}
function policySnapshot(repoDir, opts) {
  const _git = opts._git || git;
  const policyRef = opts.policyRef || 'origin/master';
  if (opts.fetch !== false && !opts.historicalRef && policyRef === 'origin/master') {
    try {
      timedPhase(
        'fetch',
        () =>
          fetchWithRaceRetry(
            repoDir,
            ['fetch', '--quiet', 'origin', '+refs/heads/master:refs/remotes/origin/master'],
            _git,
            'master',
          ),
        'target=master',
      );
    } catch (cause) {
      throw fault('fetch-fault', 'repository policy fetch failed', { cause });
    }
  }
  const sha = pin(repoDir, opts.historicalRef || policyRef, _git);
  const reader = treeReaderAt(repoDir, sha, { _git });
  // Plan 6315: the config and the battery map it merges, in one git call rather than four.
  reader.prefetch(['coord.config.json', 'scripts/coord/battery-test-map.json']);
  const io = ioFromReader(reader);
  const cfg = io.config();
  // Read the raw planStore extension beside the normalized coordination policy.
  const raw = reader.read('coord.config.json');
  const sourceConfig = raw === null ? {} : parse(raw, 'coord.config.json');
  const plansRoot = plansRootOf(sourceConfig, opts.plansRoot);
  const boardPath = norm(opts.boardPath || cfg.paths.boardFile);
  const configuredViewFolders = sourceConfig.planStore?.viewFolders;
  const viewFolders = viewFoldersFrom(sourceConfig.planStore, cfg.lanes);
  const mailReplyFolder = mailReplyFolderFrom(sourceConfig.planStore, cfg.lanes);
  if (opts.forView)
    validateTrackedViewFolders(repoDir, _git, sha, plansRoot, {
      configuredViewFolders,
      mailReplyFolder,
    });
  return {
    sha,
    reader,
    io,
    cfg,
    plansRoot,
    boardPath,
    repoDir,
    _git,
    authority: sourceConfig.planStore?.authority ?? null,
    configuredViewFolders,
    viewFolders,
    mailReplyFolder,
  };
}
function remoteTip(repoDir, ref, opts) {
  const _git = opts._git || git;
  if (opts.fetch === false) {
    const local = String(
      _git(repoDir, ['for-each-ref', '--format=%(objectname)', tracking(ref)]),
    ).trim();
    if (local) return local;
    // Local absence is never authoritative absence: a fresh single-branch clone has no ref.
    let out;
    try {
      out = lsRemoteTimed(repoDir, fullRef(ref), { _git });
    } catch (cause) {
      throw fault('fetch-fault', 'remote plans authority could not be checked', { cause });
    }
    if (String(out).trim())
      throw fault('unfetched-ref', `${fullRef(ref)} exists remotely; fetch it`);
    return null;
  }
  try {
    timedPhase(
      'fetch',
      () =>
        fetchWithRaceRetry(
          repoDir,
          ['fetch', '--quiet', 'origin', `+${fullRef(ref)}:${tracking(ref)}`],
          _git,
          'plans',
        ),
      'target=plans',
    );
    return pin(repoDir, tracking(ref), _git);
  } catch (cause) {
    // Even a missing-ref fetch failure is not sufficient evidence of remote absence.
    let out;
    try {
      out = lsRemoteTimed(repoDir, fullRef(ref), { _git });
    } catch (probe) {
      throw fault('fetch-fault', 'plans ref fetch and remote probe failed', { cause, probe });
    }
    if (!String(out).trim() && /couldn't find remote ref/i.test(errText(cause))) return null;
    throw fault('fetch-fault', 'plans ref fetch failed', { cause });
  }
}
function planPaths(policy, classify = isPlanProjectionPath) {
  const { cfg: config, plansRoot, boardPath, viewFolders, mailReplyFolder } = policy;
  const layout = { config, plansRoot, boardPath, viewFolders, mailReplyFolder };
  return policy.reader
    .list(plansRoot, { recursive: true })
    .filter((p) => p !== boardPath && classify(p, layout))
    .sort(order);
}
// Plan 5476 T2: the frozen legacy tree is hashed once per process, not once per snapshot. The
// memo is keyed on what the fingerprint is a pure function of: the plans-root TREE oid and the
// board BLOB oid at the policy commit, plus the root, the board path and the lane set the walk
// filters by. Never on the master commit sha: a land moves master while the legacy tree stays
// frozen. Only the digest is memoised; checkDrift still compares it on every call, so a changed
// legacy file (a new tree oid) misses the memo and still throws.
const fingerprintMemo = new Map();
const legacyOidsByCommit = new Map();
function legacyTreeKey(policy) {
  const at = `${policy.sha}\0${policy.plansRoot}\0${policy.boardPath}`;
  if (!legacyOidsByCommit.has(at)) {
    const oids = {};
    const out = String(
      policy._git(policy.repoDir, [
        'ls-tree',
        '-z',
        '--full-tree',
        policy.sha,
        '--',
        policy.plansRoot,
        policy.boardPath,
      ]),
    );
    for (const rec of out.split('\0')) {
      const tab = rec.indexOf('\t');
      if (tab > 0) oids[rec.slice(tab + 1)] = rec.slice(0, tab).split(' ')[2];
    }
    legacyOidsByCommit.set(
      at,
      `${oids[policy.plansRoot] ?? '-'}\0${oids[policy.boardPath] ?? '-'}`,
    );
  }
  const lanes = [
    ...new Set([
      ...Object.keys(policy.viewFolders),
      ...Object.values(policy.viewFolders),
      ...(policy.mailReplyFolder ? [policy.mailReplyFolder] : []),
    ]),
  ].sort(order);
  return `${legacyOidsByCommit.get(at)}\0${policy.plansRoot}\0${policy.boardPath}\0${lanes.join('\0')}`;
}
function fingerprint(policy) {
  const key = legacyTreeKey(policy);
  const memo = fingerprintMemo.get(key);
  if (memo) return timedPhase('fingerprint', () => memo, 'memo=hit');
  return timedPhase(
    'fingerprint',
    () => {
      const paths = planPaths(policy);
      policy.reader.prefetch([...paths, policy.boardPath]);
      const evidence = Object.fromEntries(paths.map((p) => [p, hash(policy.reader.read(p))]));
      evidence[policy.boardPath] =
        policy.reader.read(policy.boardPath) === null
          ? null
          : hash(policy.reader.read(policy.boardPath));
      const result = Object.freeze({
        paths: Object.freeze(evidence),
        digest: hash(json(evidence)),
      });
      fingerprintMemo.set(key, result);
      writeDigestCache(policy.repoDir, key, result.digest);
      return result;
    },
    'memo=miss',
  );
}
// Plan 5476 T2 (cross-process): one process still paid one full legacy hash (~9 s on the real
// store), so the DIGEST is also kept on disk under the caller's repo root, in the gitignored
// `.scratch/plan-store/`, keyed on the same full memo key. The key names the content, so an entry
// is never stale; only the digest is stored, never a drift verdict. Any unreadable, unparsable or
// foreign file is a miss; a write is atomic (temp + rename), best-effort, and keeps the last
// DIGEST_CACHE_ENTRIES keys so sessions on different tips cannot grow or thrash it.
const DIGEST_CACHE_VERSION = 1;
const DIGEST_CACHE_ENTRIES = 8;
const digestMemo = new Map();
const digestCachePath = (repoDir) =>
  join(resolve(repoDir), '.scratch', 'plan-store', 'legacy-fingerprint-cache.json');
function readDigestCache(path) {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'));
    if (value?.version !== DIGEST_CACHE_VERSION || !Array.isArray(value.entries)) return [];
    return value.entries.filter(
      (e) => /^[0-9a-f]{64}$/.test(e?.key ?? '') && /^[0-9a-f]{64}$/.test(e?.digest ?? ''),
    );
  } catch {
    return [];
  }
}
function writeDigestCache(repoDir, key, digest) {
  const path = digestCachePath(repoDir);
  const id = hash(key);
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    const entries = [{ key: id, digest }, ...readDigestCache(path).filter((e) => e.key !== id)];
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      temp,
      json({ version: DIGEST_CACHE_VERSION, entries: entries.slice(0, DIGEST_CACHE_ENTRIES) }),
    );
    renameSync(temp, path);
  } catch (error) {
    try {
      rmSync(temp, { force: true });
    } catch {
      // Best-effort like the write: a stuck temp file must never fail the read.
    }
    if (timingsOn())
      timingLine(`phase=fingerprintCache write=failed error=${JSON.stringify(error.message)}`);
  }
}
// The digest alone: process memo, then the disk cache, then a full hash (which fills both).
function legacyDigest(policy) {
  const key = legacyTreeKey(policy);
  const memo = fingerprintMemo.get(key);
  if (memo) return timedPhase('fingerprint', () => memo.digest, 'memo=hit');
  if (digestMemo.has(key)) return timedPhase('fingerprint', () => digestMemo.get(key), 'memo=hit');
  const id = hash(key);
  const disk = readDigestCache(digestCachePath(policy.repoDir)).find((e) => e.key === id);
  if (disk) {
    digestMemo.set(key, disk.digest);
    return timedPhase('fingerprint', () => disk.digest, 'memo=disk-hit');
  }
  return fingerprint(policy).digest;
}
function checkDrift(manifest, policy) {
  if (legacyDigest(policy) === manifest.legacyFingerprint?.digest) return 'frozen';
  // A mismatch names the changed paths, which needs the full per-path evidence.
  const now = fingerprint(policy);
  if (now.digest === manifest.legacyFingerprint?.digest) return 'frozen';
  // fingerprint reads only the pinned policy tree, never ignored MAIN view files.
  const tracked = Object.keys(now.paths).filter((p) => now.paths[p] !== null);
  if (manifest.phase2Complete === true && tracked.length === 0) return 'retired';
  const before = manifest.legacyFingerprint?.paths || {};
  const changedPaths = [...new Set([...Object.keys(before), ...Object.keys(now.paths)])]
    .filter((p) => before[p] !== now.paths[p])
    .sort(order);
  throw fault(
    'legacy-authority-drift',
    `frozen master plans/board changed: ${changedPaths.join(', ')}. ` +
      'Full retirement requires phase2Complete: true and zero tracked plan/board projections. ' +
      `Remove remaining projections with git rm --cached -- ${tracked.map((p) => JSON.stringify(p)).join(' ') || '<legacy projection paths>'}`,
    {
      sourceMasterSha: manifest.sourceMasterSha,
      currentMasterSha: policy.sha,
      changedPaths,
    },
  );
}
function metadata(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  const result = { frontmatterText: m?.[1] ?? null };
  for (const key of m?.[1]?.match(/^[A-Za-z][\w-]*(?=:)/gm) || [])
    result[key] = readFrontmatterScalar(text, key);
  return result;
}
// Shared by the writer and publication verification; previousText is the raw read base.
// plan 5896 S1: an existing non-archive record keeps its AUTHORED Status block with the token
// re-derived from `stage:` + folder (renderStoredStatus), so a Status-only edit is a real change.
// `lanes` (the configured lane folders) is REQUIRED: the writer and stamp-lib's publication
// verifier must render the same token, so a caller that forgets it fails loudly.
export function storedRecordText({
  previousText,
  content,
  path,
  phase2Complete,
  plansRoot,
  archiveLane,
  lanes,
}) {
  if (!lanes)
    throw new TypeError('storedRecordText: lanes (the configured lane folders) is required');
  const folder = path.slice(plansRoot.length + 1).split('/')[0];
  return previousText != null && phase2Complete && folder !== archiveLane
    ? renderStoredStatus(previousText, String(content), {
        folder,
        lanes: { ...lanes, archive: archiveLane },
      })
    : String(content);
}

function recordFor(path, text, key, policy, previous = {}) {
  const basename = path.split('/').pop();
  const statusFolder = path.slice(policy.plansRoot.length + 1).split('/')[0];
  return {
    ...previous,
    key,
    id: previous.id ?? claimedIdOfBasename(basename),
    originalPath: previous.originalPath || path,
    path,
    basename,
    statusFolder,
    text,
    metadata:
      statusFolder === policy.cfg.lanes.archive
        ? { ...previous.metadata, ...metadata(text) }
        : metadata(text),
  };
}
function enrichArchiveFacts(records, policy) {
  const ledger = new Map();
  for (const line of (policy.reader.read('docs/PLANS-INDEX.md') || '').split(/\r?\n/)) {
    const hit = /^- `([^`]+\.md)` — (.*)$/.exec(line);
    if (!hit) continue;
    const facts = parseArchiveNote(hit[2]);
    if (/reviewed branch tip `/.test(hit[2]) && facts.mergedSha) {
      facts.reviewedBranchTip = facts.mergedSha;
      delete facts.mergedSha;
    }
    ledger.set(hit[1].split('/').pop(), facts);
  }
  const archived = records.filter((r) => r.statusFolder === policy.cfg.lanes.archive);
  const missingDates = archived.filter(
    (r) => !r.metadata.archivedAt && !ledger.get(r.basename)?.archivedAt,
  );
  const gitDates = new Map();
  if (missingDates.length) {
    const wanted = new Set(missingDates.map((r) => r.path));
    const history = String(
      policy._git(policy.repoDir, [
        'log',
        '--format=%x1e%cs',
        '--diff-filter=A',
        '--name-only',
        policy.sha,
        '--',
        `${policy.plansRoot}/${policy.cfg.lanes.archive}`,
      ]),
    );
    for (const entry of history.split('\x1e').slice(1)) {
      const [date, ...paths] = entry.trim().split(/\r?\n/);
      for (const p of paths) if (wanted.has(p) && !gitDates.has(p)) gitDates.set(p, date);
    }
  }
  for (const rec of archived) {
    const fromLedger = ledger.get(rec.basename) || {};
    rec.metadata = {
      ...(gitDates.has(rec.path)
        ? { archivedAt: gitDates.get(rec.path), archiveDateSource: 'git-path-addition' }
        : {}),
      ...fromLedger,
      ...rec.metadata,
    };
    // The frozen ledger distinguishes a reviewed tip from an actual merge. Keep that distinction
    // even where an older frontmatter backfill used the legacy mergedSha field for both.
    if (fromLedger.reviewedBranchTip && rec.metadata.mergedSha === fromLedger.reviewedBranchTip) {
      rec.metadata.reviewedBranchTip = fromLedger.reviewedBranchTip;
      delete rec.metadata.mergedSha;
    }
  }
  return records;
}
function recordsFromLegacy(policy) {
  const paths = planPaths(policy, isPlanStorePath);
  const originalBlobs = new Map(
    String(policy._git(policy.repoDir, ['ls-tree', '-r', '-z', policy.sha, '--', policy.plansRoot]))
      .split('\0')
      .filter(Boolean)
      .map((line) => {
        const at = line.indexOf('\t');
        return [line.slice(at + 1), line.slice(0, at).split(' ')[2]];
      }),
  );
  const counts = new Map();
  for (const path of paths) {
    const id = claimedIdOfBasename(path.split('/').pop());
    if (id) counts.set(id, (counts.get(id) || 0) + 1);
  }
  policy.reader.prefetch(paths);
  return paths.map((path) => {
    const id = claimedIdOfBasename(path.split('/').pop());
    const key = id && counts.get(id) === 1 ? id : `legacy-${hash(path).slice(0, 24)}`;
    return {
      ...recordFor(path, policy.reader.read(path), key, policy),
      originalBlobOid: originalBlobs.get(path) || null,
    };
  });
}
// Plan 6315: the record index. One derived file on the plans ref, OUTSIDE `records/` (an older
// loader lists `records/` strictly and never lists `metadata/`), holding per record its blob id,
// path, original path and id. With it a load knows every record's path, folder and id without
// opening the record, so a one-plan read or write opens only the records it touches and its cost
// no longer grows with the archive. It is never trusted blind: every load checks each entry's
// blob id against ONE listing of `records/`, and an entry that is missing or whose blob differs
// (an older writer changed that record and left the index alone) is rebuilt by opening that one
// record. Every write by this code saves the repaired index. Deleting the file loses nothing:
// the next load rebuilds every entry (one full open, as before this plan) and the next write
// saves it again. Its name, version and parser live in plan-record-index.mjs, which a session-start
// hook reads without loading this file (plan 9531).
const INDEX_FIELDS = new Set(['key', 'id', 'originalPath', 'path', 'basename', 'statusFolder']);
// What `list` prints per plan without --full. All five are index fields, so no body opens.
const LIST_FIELDS = ['key', 'id', 'basename', 'path', 'statusFolder'];
// How many archived records a store opens one at a time before it opens the rest of the archive
// in one batch. A one-plan read or write touches a handful (the archived blockers a Blocked-by
// line names); a caller that walks the archive (build-index, an archive search) would otherwise
// pay one git call per record, so after this many it gets the whole archive in one call, as
// every load did before plan 6315. The live lanes always open together on first touch: they are
// a few hundred records at most and a board check reads most of them.
// Source (plan 6315 timed proof, 2026-11-17, real store): one archived record alone took 32-42 ms
// and the whole archive (5,969 records) 1,613 ms in one call, so the break-even is about 40
// single opens; a one-plan stamp opened no archived record at all. Eight stays far below the
// break-even while covering the few blockers a Blocked-by line names.
export const ARCHIVE_SINGLE_OPENS = 8;
// The git object id of a blob with exactly these bytes (what `git hash-object` gives when no
// filter changes them). Plan records are JSON.stringify output: no raw CR, so the repository's
// `text=auto eol=lf` attribute leaves them unchanged. `oidLength` 64 is a SHA-256 repository.
export function gitBlobId(content, oidLength = 40) {
  const body = Buffer.from(String(content), 'utf8');
  return createHash(oidLength === 64 ? 'sha256' : 'sha1')
    .update(`blob ${body.length}\0`)
    .update(body)
    .digest('hex');
}
function indexEntryOf(rec, blob) {
  return {
    blob,
    key: rec.key,
    id: rec.id ?? null,
    originalPath: rec.originalPath,
    path: rec.path,
    basename: rec.basename,
    statusFolder: rec.statusFolder,
  };
}
// One entry per line, keys sorted: small diffs, and two writers of the same store write the
// same bytes. Fields that follow from the path are left out unless the record says otherwise.
function serializeRecordIndex(index, plansRoot) {
  const lines = [...index.keys()].sort(order).map((key) => {
    const e = index.get(key);
    const c = { b: e.blob, p: e.path, i: e.id };
    if (e.originalPath !== e.path) c.o = e.originalPath;
    if (e.basename !== e.path.split('/').pop()) c.n = e.basename;
    if (e.statusFolder !== folderOf(e.path, plansRoot)) c.s = e.statusFolder;
    return `  ${JSON.stringify(key)}: ${JSON.stringify(c)}`;
  });
  return `{\n "version": ${RECORD_INDEX_VERSION},\n "records": {\n${lines.join(',\n')}\n }\n}\n`;
}
function checkRecordPath(path, plansRoot, where) {
  if (
    typeof path !== 'string' ||
    !path.startsWith(`${plansRoot}/`) ||
    path.includes('/../') ||
    path.includes('\\')
  )
    throw fault('malformed-store', `record path invalid: ${where}`);
}
// The per-record rules, run whenever a record is opened (and so for every record a write
// touches, since the write opens what it changes).
function parseStoredRecord(text, physical, key, plansRoot) {
  if (text === null) throw fault('malformed-store', `manifest record missing: ${physical}`);
  const rec = parse(text, physical);
  if (
    rec.key !== key ||
    typeof rec.text !== 'string' ||
    typeof rec.path !== 'string' ||
    typeof rec.originalPath !== 'string'
  ) {
    throw fault('malformed-store', `record invalid: ${physical}`);
  }
  checkRecordPath(rec.path, plansRoot, physical);
  return rec;
}
// A store record whose body is opened on first read. The index fields answer without opening;
// any other read (text, metadata, a spread, JSON) opens it. Writes go to a private copy, so a
// caller that edits a listed record never changes the store's own. `omitText` hides `text`, as
// listPlans({ includeText: false }) always has.
const LAZY = new WeakMap();
function lazyRecord(entry, open, { omitText = false } = {}) {
  let own = null;
  const full = () => own || open();
  const materialize = () => {
    if (own) return own;
    own = { ...open() };
    if (omitText) delete own.text;
    return own;
  };
  const hidden = (k) => omitText && !own && k === 'text';
  const has = (k) =>
    !hidden(k) && (own ? Object.hasOwn(own, k) : INDEX_FIELDS.has(k) || Object.hasOwn(open(), k));
  const target = {};
  for (const k of INDEX_FIELDS) target[k] = entry[k];
  const proxy = new Proxy(target, {
    get(t, k) {
      if (typeof k === 'symbol') return Reflect.get(own || t, k);
      if (hidden(k)) return undefined;
      if (!own && INDEX_FIELDS.has(k)) return entry[k];
      // Object.prototype names (toString, constructor, ...) are never record fields.
      if (!own && k in Object.prototype) return Reflect.get(t, k);
      return full()[k];
    },
    has: (_t, k) => (typeof k === 'symbol' ? false : has(k)),
    ownKeys: () => Object.keys(full()).filter((k) => !hidden(k)),
    getOwnPropertyDescriptor(_t, k) {
      if (typeof k === 'symbol' || !has(k)) return undefined;
      return { value: full()[k], writable: true, enumerable: true, configurable: true };
    },
    set(_t, k, v) {
      materialize()[k] = v;
      return true;
    },
    deleteProperty(_t, k) {
      delete materialize()[k];
      return true;
    },
    defineProperty(_t, k, d) {
      Object.defineProperty(materialize(), k, d);
      return true;
    },
  });
  LAZY.set(proxy, { entry, full, materialized: () => own !== null });
  return proxy;
}
// A listed copy of a record: lazy over the same opened body, or a plain copy of a plain record.
function copyRecord(rec, { omitText = false } = {}) {
  const lazy = LAZY.get(rec);
  if (lazy && !lazy.materialized()) return lazyRecord(lazy.entry, lazy.full, { omitText });
  return omitText
    ? Object.fromEntries(Object.entries(rec).filter(([k]) => k !== 'text'))
    : { ...rec };
}
function loadStore(reader, opts = {}) {
  return timedPhase('loadStore', () => loadStoreRecords(reader, opts));
}
function loadStoreRecords(reader, { allowIncomplete = false, archiveLane = 'archive' } = {}) {
  reader.prefetch([MANIFEST, RECORD_INDEX, BOARD, SESSIONS]);
  const raw = reader.read(MANIFEST);
  if (raw === null) throw fault('malformed-store', 'manifest.json missing from existing ref');
  const manifest = parse(raw, MANIFEST);
  if (
    manifest.schemaVersion !== VERSION ||
    !Array.isArray(manifest.recordKeys) ||
    !manifest.legacyFingerprint ||
    !manifest.plansRoot ||
    !manifest.boardPath
  ) {
    throw fault('malformed-store', 'manifest shape/schema invalid');
  }
  if (!manifest.ready && !allowIncomplete)
    throw fault('incomplete-store', `import stage ${manifest.stage || 'unknown'} is not ready`);
  if (new Set(manifest.recordKeys).size !== manifest.recordKeys.length)
    throw fault('malformed-store', 'duplicate manifest record keys');
  const physical = manifest.recordKeys.map((key) => {
    if (!/^[A-Za-z0-9_-]+$/.test(key)) throw fault('malformed-store', `unsafe record key ${key}`);
    return `records/${key}.json`;
  });
  const plansRoot = manifest.plansRoot;
  // ONE listing of records/ gives every record's blob id (the index check) and the inventory.
  const actual = timedPhase('listRecords', () =>
    reader.list('records', { recursive: true }).sort(order),
  );
  const listed = new Set(actual);
  for (const path of physical)
    if (!listed.has(path)) throw fault('malformed-store', `manifest record missing: ${path}`);
  if (json(actual) !== json([...physical].sort(order)))
    throw fault('malformed-store', 'record inventory differs from manifest');
  const stored = parseRecordIndex(reader.read(RECORD_INDEX), plansRoot);
  const opened = new Map(); // key -> parsed record
  const index = new Map(); // key -> entry, in manifest order
  const stale = [];
  manifest.recordKeys.forEach((key, i) => {
    const blob = reader.blobId(physical[i]);
    const e = stored.get(key);
    // An entry is trusted only on its blob id, and only while the fields that follow from its
    // path agree with it (a hand-edited or buggy index that moved a folder is rebuilt).
    if (
      e &&
      e.blob === blob &&
      e.statusFolder === folderOf(e.path, plansRoot) &&
      e.basename === e.path.split('/').pop()
    )
      index.set(key, e);
    else {
      index.set(key, null);
      stale.push(i);
    }
  });
  if (stale.length) {
    timedPhase(
      'indexRebuild',
      () => {
        reader.prefetch(stale.map((i) => physical[i]));
        for (const i of stale) {
          const key = manifest.recordKeys[i];
          const rec = parseStoredRecord(reader.read(physical[i]), physical[i], key, plansRoot);
          opened.set(key, rec);
          index.set(key, indexEntryOf(rec, reader.blobId(physical[i])));
        }
      },
      `entries=${stale.length}`,
    );
  }
  // The whole-store rules, over the index: every record's path is safe and no two share one.
  for (const [key, e] of index) checkRecordPath(e.path, plansRoot, `records/${key}.json`);
  if (new Set([...index.values()].map((e) => e.path)).size !== index.size)
    throw fault('malformed-store', 'duplicate virtual plan paths');
  const isArchived = (key) => index.get(key).statusFolder === archiveLane;
  let archiveSingles = 0;
  // Open these keys in one git call, check each against the per-record rules and its entry.
  const openKeys = (keys) => {
    const want = keys.filter((k) => !opened.has(k));
    if (!want.length) return;
    timedPhase(
      'openRecords',
      () => {
        reader.prefetch(want.map((k) => `records/${k}.json`));
        for (const key of want) {
          const path = `records/${key}.json`;
          const rec = parseStoredRecord(reader.read(path), path, key, plansRoot);
          const e = index.get(key);
          for (const field of INDEX_FIELDS)
            if ((rec[field] ?? null) !== (e[field] ?? null))
              throw fault('malformed-store', `record index differs from record: ${path}`);
          opened.set(key, rec);
        }
      },
      `records=${want.length}`,
    );
  };
  const open = (key) => {
    if (opened.has(key)) return opened.get(key);
    if (!isArchived(key)) openKeys([...index.keys()].filter((k) => !isArchived(k)));
    else if (archiveSingles < ARCHIVE_SINGLE_OPENS) {
      archiveSingles += 1;
      openKeys([key]);
    } else openKeys([...index.keys()].filter(isArchived));
    return opened.get(key);
  };
  const records = manifest.recordKeys.map((key) => lazyRecord(index.get(key), () => open(key)));
  const board = reader.read(BOARD);
  if (manifest.boardPresent && board === null)
    throw fault('malformed-store', 'board metadata missing');
  const sessionsText = reader.read(SESSIONS);
  const boardSessions = sessionsText === null ? null : parse(sessionsText, SESSIONS);
  if (boardSessions !== null && (typeof boardSessions !== 'object' || Array.isArray(boardSessions)))
    throw fault('malformed-store', SESSIONS);
  return {
    manifest,
    records,
    board,
    boardSessions,
    index,
    oidLength: (reader.blobId(physical[0]) || reader.sha || '').length || 40,
  };
}
// Plan 6315: the index a write leaves behind: the store's own entries, minus the records it
// removed, with a fresh entry (and blob id) for each record it wrote.
function indexAfterWrite(store, records, out) {
  const next = new Map();
  for (const key of [...records.keys()].sort(order)) {
    const path = `records/${key}.json`;
    next.set(
      key,
      out[path]
        ? indexEntryOf(records.get(key), gitBlobId(out[path], store.oidLength))
        : store.index.get(key),
    );
  }
  return next;
}
// The index of a complete record set (import and reconcile write every record at once).
function indexOfRecords(records, plansRoot, oidLength) {
  const index = new Map();
  for (const rec of records) index.set(rec.key, indexEntryOf(rec, gitBlobId(json(rec), oidLength)));
  return serializeRecordIndex(index, plansRoot);
}
const storeOf = (snapshot) => STORES.get(snapshot) || null;
const STORES = new WeakMap();
// Plan 5476 T2: the store a publish produced, rebuilt from the attempt that published it, so the
// refresh needs no re-read. Records come back through the same JSON parse loadStore applies, in
// manifest order. Anything inconsistent returns null and the caller reads the ref instead.
function publishedStore(attempt, publishedSha) {
  if (!attempt?.store) return null;
  const { store, out } = attempt;
  // A no-op publication (nothing to write, or every blob already on the tip) IS the tip.
  if (publishedSha === attempt.tip) return store;
  if (!attempt.tip || out[MANIFEST] == null) return null;
  const manifest = parse(out[MANIFEST], MANIFEST);
  const byKey = new Map(store.records.map((r) => [r.key, r]));
  const records = [];
  for (const key of manifest.recordKeys) {
    const path = `records/${key}.json`;
    const rec = out[path] === undefined ? byKey.get(key) : out[path] && parse(out[path], path);
    if (!rec) return null;
    records.push(rec);
  }
  return {
    manifest,
    records,
    board: out[BOARD] === undefined ? store.board : out[BOARD],
    boardSessions:
      out[SESSIONS] === undefined
        ? store.boardSessions
        : out[SESSIONS] === null
          ? null
          : parse(out[SESSIONS], SESSIONS),
    index: attempt.index || store.index,
    oidLength: store.oidLength,
  };
}
// Plan 6083: what one publication changed, for an incremental MAIN view refresh: the tip it
// built on and every plan path whose record it wrote or removed (the old and the new path of a
// moved record both count).
function publishedChange(attempt) {
  if (!attempt?.tip || !attempt.store) return {};
  const before = new Map(attempt.store.records.map((r) => [r.key, r.path]));
  const changedPaths = new Set();
  for (const [path, content] of Object.entries(attempt.out || {})) {
    const m = /^records\/(.+)\.json$/.exec(path);
    if (!m) continue;
    if (before.has(m[1])) changedPaths.add(before.get(m[1]));
    if (content) changedPaths.add(parse(content, path).path);
  }
  return { baseSha: attempt.tip, changedPaths: [...changedPaths] };
}
function snapshotOf(policy, sha, store = null) {
  const source = store ? 'plans' : 'legacy';
  const records = store?.records || recordsFromLegacy(policy);
  const manifest = store?.manifest || null;
  const root = manifest?.plansRoot || policy.plansRoot;
  const boardPath = manifest?.boardPath || policy.boardPath;
  const byPath = new Map(records.map((r) => [r.path, r]));
  const owned = (path) => isPlanStorePath(path, { config: policy.cfg, plansRoot: root, boardPath });
  const virtual = {
    sha,
    tip: sha,
    source,
    policySha: policy.sha,
    read(path) {
      const p = norm(path);
      if (byPath.has(p)) return byPath.get(p).text;
      if (p === boardPath) return store ? store.board : policy.reader.read(p);
      if (owned(p)) return null;
      return policy.reader.read(p);
    },
    list(dir = '', { recursive = false } = {}) {
      const d = norm(dir),
        prefix = d ? `${d}/` : '';
      const under = (p) =>
        p.startsWith(prefix) && (recursive || !p.slice(prefix.length).includes('/'));
      const paths = new Set(policy.reader.list(d, { recursive }).filter((p) => !owned(p)));
      for (const p of byPath.keys()) if (under(p)) paths.add(p);
      if (under(boardPath) && virtual.read(boardPath) !== null) paths.add(boardPath);
      return [...paths].sort(order);
    },
    exists(path) {
      const p = norm(path);
      if (virtual.read(p) !== null) return true;
      return virtual.list(p, { recursive: true }).length > 0;
    },
    prefetch(paths = []) {
      policy.reader.prefetch(paths.filter((p) => !owned(norm(p))));
    },
  };
  const io = ioFromReader(virtual, { policyIo: policy.io });
  Object.assign(io, {
    source,
    policySha: policy.sha,
    phase2Complete: manifest?.phase2Complete === true,
    plansRoot: root,
  });
  virtual.io = io;
  const readPlan = (query) => {
    const q = norm(query);
    const exact = records.find((r) => r.path === q || r.key === q);
    if (exact) return exact;
    const hits = records.filter((r) => r.id === q || r.basename === q);
    if (hits.length > 1)
      throw fault('ambiguous-plan', `${q} names ${hits.map((r) => r.path).join(', ')}`);
    return hits[0] || null;
  };
  const snapshot = {
    source,
    sha,
    policySha: policy.sha,
    manifest,
    reader: virtual,
    io,
    readPlan,
    ownsPath: owned,
    configuredViewFolders: policy.configuredViewFolders,
    viewFolders: policy.viewFolders,
    mailReplyFolder: policy.mailReplyFolder,
    boardSessions: store?.boardSessions ?? null,
    // Plan 6315: a listed store record is a lazy copy; its body opens only when read.
    listPlans: ({ status, includeText = true } = {}) =>
      records
        .filter((r) => !status || r.statusFolder === status)
        .map((r) => copyRecord(r, { omitText: !includeText })),
  };
  if (store) STORES.set(snapshot, store);
  return snapshot;
}

function missingAuthority() {
  return fault(
    'plans-ref-missing',
    'plans authority ref is absent remotely but coord.config.json records the store as the authority; never write the master projection — restore refs/heads/coord/plans first',
  );
}

// Plan 6083: a current read fetches master (policy) and the plans ref in ONE git fetch. On this
// machine a fetch costs about 2 s whatever it carries (2026-11-13: master alone 2.0-2.2 s, master
// and plans together 1.8-2.4 s), so two fetches per snapshot paid that twice. Plan 6315 measured
// where that time goes (2026-11-17, GIT_TRACE2_PERF, 2.7 s fetch of the plans ref): about 1.4 s
// is Git Credential Manager, started once to read the login and once to save it back, and the
// rest the network round trip. On a loaded machine (2026-11-16 evening) the same fetch took 7 to
// 19 s, so the helper's start-up is the part that grows; the helper is machine set-up, not this
// code (docs/handoff/infra-debt.md). Both refs are still
// pinned independently afterwards. If the combined fetch fails for any reason, the read falls
// back to the two separate fetches, which classify each ref's failure as before.
function fetchBothOnce(repoDir, opts) {
  if (
    opts.fetch === false ||
    opts.historicalRef ||
    opts.plansSha ||
    (opts.policyRef || 'origin/master') !== 'origin/master'
  )
    return opts;
  const ref = opts.ref || PLANS_REF;
  const turn = fullRef(ref) === fullRef(PLANS_REF) ? [PLANS_TURN_REFSPEC] : [];
  // A writer's board sources (claims and queue) ride the same fetch when it asks for them.
  // The ready board's checker asks for the drain statuses with them (plan 9479).
  const board =
    opts.boardSources && !opts.boardSources.prefetched
      ? boardSourceRefspecs({ statuses: opts.boardSources.statuses === true })
      : [];
  try {
    timedPhase(
      'fetch',
      () =>
        fetchWithRaceRetry(
          repoDir,
          [
            'fetch',
            '--quiet',
            ...(board.length || turn.length ? ['--prune'] : []),
            'origin',
            '+refs/heads/master:refs/remotes/origin/master',
            `+${fullRef(ref)}:${tracking(ref)}`,
            ...board,
            ...turn,
          ],
          opts._git || git,
          board.length ? 'master+plans+board' : 'master+plans',
        ),
      board.length ? 'target=master+plans+board' : 'target=master+plans',
    );
  } catch {
    return opts;
  }
  if (board.length) opts.boardSources.prefetched = true;
  return { ...opts, fetch: false };
}
/** Current reads pin authority and repository policy independently. Explicit history stays historical. */
export function readPlanSnapshot(repoDir, opts = {}) {
  return timedPhase('readPlanSnapshot', () => readPlanSnapshotOnce(repoDir, opts));
}
function readPlanSnapshotOnce(repoDir, optsIn) {
  const opts = fetchBothOnce(repoDir, optsIn);
  const policy = policySnapshot(repoDir, opts);
  if (opts.historicalRef) return snapshotOf(policy, policy.sha);
  const sha = opts.plansSha
    ? pin(repoDir, opts.plansSha, opts._git || git)
    : remoteTip(repoDir, opts.ref || PLANS_REF, opts);
  if (!sha) {
    if (policy.authority) throw missingAuthority();
    return snapshotOf(policy, policy.sha);
  }
  const store = loadStore(treeReaderAt(repoDir, sha, { _git: opts._git || git }), {
    archiveLane: policy.cfg.lanes.archive,
  });
  checkDrift(store.manifest, policy);
  return snapshotOf(policy, sha, store);
}
// Resolve the authored raw body and persist its blob for whole-body stale-base guards.
export function resolvePlanBase(repoDir, idOrPath, opts = {}) {
  const snapshot = opts.snapshot || readPlanSnapshot(repoDir, opts);
  const plan = snapshot.readPlan(idOrPath);
  // Legacy callers may name an explicit Markdown path outside the plan catalog.
  const text = plan
    ? (plan.text ?? snapshot.io.read(plan.path))
    : snapshot.source === 'legacy'
      ? snapshot.io.read(idOrPath)
      : null;
  if (text === null) throw fault('plan-not-found', String(idOrPath));
  const baseSha = (opts._git || git)(repoDir, ['hash-object', '-w', '--stdin'], {
    input: text,
  }).trim();
  return { text, baseSha };
}
export function currentPlanIo(repoDir, opts = {}) {
  return planIoOf(repoDir, readPlanSnapshot(repoDir, opts), opts);
}
/** Plan 6083: the io currentPlanIo returns, over a snapshot the caller already holds. */
export function planIoOf(repoDir, snapshot, opts = {}) {
  return opts.raw ||
    opts.historicalRef ||
    snapshot.source !== 'plans' ||
    !snapshot.manifest.phase2Complete
    ? snapshot.io
    : timedPhase('boardView', () => boardViewIo(repoDir, snapshot, opts));
}

/** Control-plane inspection remains available while normal record reads refuse an import. */
export function planStoreStatus(repoDir, opts = {}) {
  const policy = policySnapshot(repoDir, opts);
  const sha = remoteTip(repoDir, opts.ref || PLANS_REF, opts);
  if (!sha)
    return {
      source: 'legacy',
      sha: policy.sha,
      policySha: policy.sha,
      manifest: null,
      ...(policy.authority
        ? { fault: { code: missingAuthority().code, message: missingAuthority().message } }
        : {}),
    };
  const { manifest } = loadStore(treeReaderAt(repoDir, sha, { _git: opts._git || git }), {
    allowIncomplete: true,
  });
  let drift = null;
  let legacyView = null;
  try {
    legacyView = checkDrift(manifest, policy);
  } catch (error) {
    if (error.code !== 'legacy-authority-drift') throw error;
    drift = { code: error.code, message: error.message, changedPaths: error.changedPaths };
  }
  return { source: 'plans', sha, policySha: policy.sha, manifest, legacyView, drift };
}

// Writers retain raw bytes for replayable metadata edits, but decisions can inspect the same
// pinned plan snapshot through the shared live projection (phase2 stores only).
function attachBoardView(repoDir, snapshot, opts) {
  snapshot.io.boardView = timedPhase('boardView', () =>
    boardViewIo(repoDir, snapshot, opts),
  ).boardView;
  return snapshot;
}

/**
 * Plan 5476 T1: the READ pass of a two-pass writer (edit-plan, move-plan). ONE snapshot, handed
 * to the caller in the same shape planStoreWrite's `mutate` receives (`snapshot.reader`, its
 * `io`, `boardView` on a phase2 store), so every gate runs on it exactly as it would inside a
 * publish. It never publishes and never refreshes the MAIN view: the write pass owns both.
 */
export function readPlanSnapshotForWrite(repoDir, opts = {}) {
  const snapshot = readPlanSnapshot(repoDir, opts);
  if (snapshot.manifest?.phase2Complete) attachBoardView(repoDir, snapshot, opts);
  return snapshot;
}

// The plans turn: how a writer that keeps losing races to writers on OTHER machines gets to finish.
// It writes a request on a small ref beside the store; a writer that sees a fresh one from someone
// else lets it go first, once. It is timing only: the push lease and the receipt decide every
// write, so a request that is lost, late, ignored or superseded costs at most a retry.
const PLANS_TURN_REF = coordRef('plans-waiting');
// A pattern, so that a fetch carrying it succeeds while the ref does not exist.
const PLANS_TURN_REFSPEC = `+${PLANS_TURN_REF}*:${tracking(PLANS_TURN_REF)}*`;
// Five writers on one store all get in within three tries; past that, a writer is being starved.
const PLANS_TURN_LOSSES = 3;
// One try of a slow writer took about 30 s; a request covers three, then nobody heeds it.
const PLANS_TURN_TRY_MS = 30_000;
const PLANS_TURN_TTL_MS = 3 * PLANS_TURN_TRY_MS;
// A look is one fetch, about 2 s; every 5 s keeps a waiting writer mostly idle.
const PLANS_TURN_POLL_MS = 5_000;
// What this process wrote itself or has already waited for: neither delays it (again).
const settledTurns = new Set();
const plansTurnNotePath = (repoDir) =>
  join(resolve(repoDir), '.scratch', 'plan-store', 'ignored-plans-turn');
function plansTurn(repoDir, { _git = git, _now = Date.now, _sleep = sleepSync, log } = {}) {
  const say = typeof log === 'function' ? log : console.error;
  const token = randomUUID();
  let tip = null; // the request ref as last read
  let mine = null; // our own request's commit
  let off = false; // given up on for this write
  let waited = false;
  const giveUp = (why) => {
    if (!off)
      say(`plan-store: the request for the next turn is ignored (${why}); writing without it.`);
    off = true;
  };
  // One line per odd request and clone, not per write: it stays on the ref until it is superseded.
  const oddOnce = (sha, why) => {
    const path = plansTurnNotePath(repoDir);
    try {
      if (readFileSync(path, 'utf8') === sha) return;
    } catch {
      // nothing noted yet
    }
    say(`plan-store: another writer's request for the next turn is ignored (${why}).`);
    try {
      mkdirSync(dirname(path), { recursive: true });
      atomicWriteTextSync(path, sha);
    } catch {
      // the line is only printed again
    }
  };
  const bounded = (timeoutMs) => (dir, args, opts) =>
    boundedGit(dir, args, { ...opts, _git, timeoutMs });
  // The request as the last fetch left it, no network. `fresh`: someone may be relying on it.
  const read = () => {
    const out = String(
      _git(repoDir, [
        'for-each-ref',
        '--format=%(objectname) %(committerdate:unix) %(contents)',
        tracking(PLANS_TURN_REF),
      ]),
    ).trim();
    if (!out) return { sha: null, fresh: false };
    const [, sha, committed, body] = /^(\S+) (\d+) ([^]*)$/.exec(out) || [];
    if (!sha) throw new Error('unexpected answer');
    let hint = null;
    try {
      hint = JSON.parse(body);
    } catch {
      // judged below
    }
    if (hint?.state === 'released') return { sha, fresh: false };
    const age = _now() - hint?.at;
    if (hint?.state !== 'waiting' || !hint.token || typeof hint.at !== 'number') {
      oddOnce(sha, 'malformed');
      // It could still be a live request of another version: nobody waits for it or replaces it
      // before it would have expired.
      return { sha, fresh: _now() - committed * 1000 <= PLANS_TURN_TTL_MS, odd: true };
    }
    if (age > PLANS_TURN_TTL_MS) oddOnce(sha, 'expired');
    else if (age < -PLANS_TURN_TTL_MS) oddOnce(sha, 'its time lies far ahead');
    else return { sha, fresh: true, token: hint.token };
    return { sha, fresh: false };
  };
  // A turn that cannot be read or written never stops the write.
  const guarded = (fn, otherwise) => {
    if (off) return otherwise;
    try {
      return fn();
    } catch (e) {
      giveUp(errSummary(e));
      return otherwise;
    }
  };
  const heeds = (hint) => hint.fresh && !hint.odd && !settledTurns.has(hint.token);
  return {
    refspecs: [PLANS_TURN_REFSPEC],
    asked: () =>
      guarded(() => {
        if (waited) return false;
        tip = read();
        return heeds(tip);
      }, false),
    wait: ({ leftMs }) =>
      guarded(() => {
        waited = true;
        const until = _now() + Math.min(PUBLISH_TURN_WAIT_MS, leftMs);
        const left = () => until - _now();
        if (left() <= 0) return;
        say('plan-store: another writer asked for the next turn; waiting for it, at most 60 s.');
        while (left() > 0 && heeds(tip)) {
          boundedGitWithLockRetry(
            repoDir,
            ['fetch', '--quiet', '--prune', 'origin', PLANS_TURN_REFSPEC],
            { _git, timeoutMs: Math.min(PLANS_TURN_TRY_MS, left()) },
          );
          const { token: held } = tip;
          tip = read();
          if (!heeds(tip)) return;
          if (left() > 0) _sleep(Math.min(PLANS_TURN_POLL_MS, left()));
          if (left() <= 0) settledTurns.add(held);
        }
      }),
    ask: ({ losses, leftMs }) =>
      guarded(() => {
        if (mine || losses < PLANS_TURN_LOSSES) return;
        const { sha, fresh } = read();
        const timeoutMs = Math.min(PLANS_TURN_TRY_MS, leftMs());
        if (fresh || timeoutMs <= 0) return;
        settledTurns.add(token);
        const got = acquireRefLease(repoDir, {
          ref: PLANS_TURN_REF,
          expectTip: sha,
          message: json({ v: 1, state: 'waiting', token, at: _now(), host: hostname() }),
          gitImpl: bounded(timeoutMs),
        });
        if (got.won) {
          mine = got.sha;
          say(
            `plan-store: ${losses} tries lost to other writers; asked them to let this one go first.`,
          );
        } else if (got.error) giveUp(errSummary({ stderr: got.stderr }));
      }),
    close: () => {
      if (!mine) return;
      const sha = mine;
      mine = null;
      try {
        // Only over our own commit: a writer that took over an expired request keeps it.
        const done = timedPhase('publish.release', () =>
          releaseRefLease(repoDir, {
            ref: PLANS_TURN_REF,
            expectedSha: sha,
            message: json({ v: 1, state: 'released' }),
            gitImpl: bounded(PLANS_TURN_TRY_MS),
          }),
        );
        if (done.error) giveUp(`not released: ${errSummary({ stderr: done.stderr })}`);
      } catch (e) {
        giveUp(`not released: ${errSummary(e)}`);
      }
    },
  };
}
let writing = 0; // store writes under way in this process, one inside another's `mutate`

/** One CAS mutation of virtual plan paths plus complete board; mixed authority writes refuse. */
export function planStoreWrite(repoDir, options = {}) {
  writing += 1;
  try {
    return timedPhase('planStoreWrite', () => planStoreWriteOnce(repoDir, options));
  } finally {
    writing -= 1;
  }
}
// Plan 6083: how long one store write keeps rebuilding on a moving tip before it gives up. A
// rejected push means another session published first, so the write re-reads the tip and tries
// again; a fixed count of 8 ended moves on a busy day (2026-11-13, "origin kept advancing"). The
// coord-op journal's move-plan publishes (n=503, 2026-09-24 to 2026-11-12) took p50 9.6 s and
// p90 72.5 s; five minutes sits well past that, while a push that cannot land in five minutes
// is an origin fault, not contention.
export const PLAN_STORE_PUBLISH_DEADLINE_MS = 5 * 60 * 1000;
function planStoreWriteOnce(repoDir, options) {
  const { mutate, writePlans = {}, refresh = true, receipt, initialSnapshot, ...opts } = options;
  // Plan 6083: a two-pass writer hands in its read pass's snapshot rather than paying a third
  // full read of the store. A tip that moved since is found by the publish below (its push lease
  // refuses, the next attempt fetches the new tip and the mutate rebuilds on it).
  const initial = initialSnapshot ?? readPlanSnapshot(repoDir, opts);
  const sessionOwner = initial.manifest?.phase2Complete ? coordinationSessionId() : null;
  const policy = policySnapshot(repoDir, { ...opts, fetch: false, policyRef: initial.policySha });
  const validatePaths = (changes) => {
    for (const p of Object.keys(changes)) {
      const parts = norm(p)
        .slice(policy.plansRoot.length + 1)
        .split('/');
      if (
        !isPlanStorePath(p, {
          config: policy.cfg,
          plansRoot: policy.plansRoot,
          boardPath: policy.boardPath,
        })
      ) {
        throw fault(
          'mixed-authority-write',
          `${p} is not a plan or board; publish support effects separately`,
        );
      }
    }
    return changes;
  };
  if (initial.source === 'legacy') {
    return {
      ...timedPhase(
        'publish',
        () =>
          coordWrite(repoDir, {
            ...opts,
            mutate: (reader) => validatePaths({ ...writePlans, ...mutate?.(reader) }),
          }),
        'source=legacy',
      ),
      source: 'legacy',
    };
  }
  let attempt = null;
  const result = timedPhase('publish', () =>
    publishToRef({
      ...opts,
      repoDir,
      ref: branch(opts.ref || PLANS_REF),
      preserveFormatting: true,
      // Plan 6083: the initial snapshot fetched this tip moments ago, so attempt 1 builds on it
      // without another fetch; a stale tip is refused by the lease and the retry fetches.
      knownTip: initial.sha,
      deadlineMs: opts.deadlineMs ?? PLAN_STORE_PUBLISH_DEADLINE_MS,
      _phase: timedPhase,
      // Plan 6315: writers on this machine take turns rather than race (coord-git acquirePublishTurn).
      turn: true,
      // No part for a nested write (the write around it holds the local turn), nor for one valid on
      // a single tip only (it cannot let another go first).
      waitingTurn:
        writing === 1 && opts.expectedTip === undefined && fullRef(opts.ref) === fullRef(PLANS_REF)
          ? plansTurn(repoDir, opts)
          : null,
      mutate(reader) {
        // Plan 5476 T2: the tip this attempt reads is usually the very commit the initial snapshot
        // loaded and validated a moment ago; the same commit is the same tree, so its store is
        // reused rather than re-read. A newer tip (a sibling published) loads and validates afresh.
        const store =
          reader.tip && reader.tip === initial.sha && storeOf(initial)
            ? storeOf(initial)
            : loadStore(reader, { archiveLane: policy.cfg.lanes.archive });
        checkDrift(store.manifest, policy);
        // What this attempt publishes; the published tree is exactly its tip plus `out`.
        attempt = { tip: reader.tip, store, out: {} };
        if (receipt) {
          if (!receipt.key || receipt.value == null)
            throw fault('invalid-receipt', 'receipt requires key and value');
          const existing = store.manifest.receipts?.[receipt.key];
          if (existing !== undefined) {
            if (json(existing) !== json(receipt.value))
              throw fault('receipt-conflict', `receipt ${receipt.key} differs from this operation`);
            return {};
          }
        }
        const before = snapshotOf(policy, reader.tip, store);
        if (store.manifest.phase2Complete) attachBoardView(repoDir, before, opts);
        const changes = validatePaths({
          ...writePlans,
          ...timedPhase('compute', () => mutate?.(before.reader)),
        });
        if (!Object.keys(changes).length && !receipt) return {};
        const records = new Map(store.records.map((r) => [r.key, r]));
        const setKeys = new Set();
        const deleted = new Map();
        for (const [path, content] of Object.entries(changes)) {
          if (content != null || norm(path) === policy.boardPath) continue;
          const previous = store.records.find((r) => r.path === norm(path));
          if (previous) {
            deleted.set(previous.key, previous);
            records.delete(previous.key);
          }
        }
        const out = {};
        for (const [path, content] of Object.entries(changes)) {
          const p = norm(path);
          if (p === policy.boardPath) {
            out[BOARD] = content;
            if (store.manifest.phase2Complete && content !== null) {
              out[SESSIONS] = json(
                boardSessionMetadata(content, store.boardSessions || {}, {
                  owner: sessionOwner,
                  before: store.board,
                }),
              );
            } else if (store.manifest.phase2Complete) out[SESSIONS] = json({});
            continue;
          }
          if (content == null) continue;
          const basename = p.split('/').pop();
          let previous = store.records.find((r) => r.path === p);
          // Existing moves retain identity, including exceptional historical keys.
          if (!previous) {
            const candidates = [...deleted.values()].filter((r) => r.basename === basename);
            if (candidates.length === 1) previous = candidates[0];
          }
          const id = claimedIdOfBasename(basename);
          if (!previous && id) {
            const candidates = [...deleted.values()].filter((r) => r.id === id);
            if (candidates.length > 1)
              throw fault(
                'ambiguous-plan-move',
                `${id} matches multiple deleted historical records; rename by stable key separately`,
              );
            if (candidates.length === 1) previous = candidates[0];
          }
          const key = previous?.key || id || `legacy-${hash(p).slice(0, 24)}`;
          const collision = records.get(key);
          if (collision && collision.path !== p && collision.path !== previous?.path)
            throw fault('plan-key-collision', `${key} already names ${collision.path}`);
          setKeys.add(key);
          records.set(
            key,
            recordFor(
              p,
              storedRecordText({
                previousText: previous?.text,
                content,
                path: p,
                phase2Complete: store.manifest.phase2Complete,
                plansRoot: policy.plansRoot,
                archiveLane: policy.cfg.lanes.archive,
                lanes: policy.cfg.lanes,
              }),
              key,
              policy,
              previous,
            ),
          );
        }
        for (const rec of store.records)
          if (!records.has(rec.key)) out[`records/${rec.key}.json`] = null;
        // Plan 6083: only a record this change map set can differ from the store; every other
        // entry is the store's own object. Comparing all of them (a find per record, two
        // serialisations each) cost seconds per publish attempt on ~5,900 records.
        const stored = new Map(store.records.map((r) => [r.key, r]));
        for (const key of setKeys) {
          const rec = records.get(key);
          if (rec && json(stored.get(key)) !== json(rec)) out[`records/${key}.json`] = json(rec);
        }
        if (Object.keys(out).length || receipt) {
          // Plan 6315: every write saves the index of the store it leaves (repairing any entry an
          // older writer left stale); an unchanged index is the same blob and publishes nothing.
          attempt.index = indexAfterWrite(store, records, out);
          out[RECORD_INDEX] = serializeRecordIndex(attempt.index, store.manifest.plansRoot);
          out[MANIFEST] = json({
            ...store.manifest,
            recordKeys: [...records.keys()].sort(order),
            receipts: {
              ...store.manifest.receipts,
              ...(receipt ? { [receipt.key]: receipt.value } : {}),
            },
            boardPresent:
              out[BOARD] === undefined ? store.manifest.boardPresent : out[BOARD] !== null,
          });
        }
        attempt.out = out;
        return out;
      },
    }),
  );
  requirePublished(result);
  const publishedSha = result.sha;
  // Independent refs cannot exclude an old writer: retain successful publication evidence.
  let afterPolicy;
  try {
    afterPolicy = policySnapshot(repoDir, opts);
    timedPhase('afterDrift', () => checkDrift(initial.manifest, afterPolicy));
  } catch (e) {
    e.publishedSha = publishedSha;
    throw e;
  }
  const answer = {
    ...result,
    source: 'plans',
    ref: fullRef(opts.ref || PLANS_REF),
    publishedSha,
    policySha: policy.sha,
  };
  if (refresh) {
    try {
      // Plan 5476 T2: the view shows the store this call just published (its tip plus the
      // published change map, read against the post-publish policy that afterDrift checked),
      // not a fourth fetched snapshot. A view a sibling already moved past ours is left alone.
      const published = publishedStore(attempt, publishedSha);
      answer.refresh = timedPhase('refresh', () =>
        refreshPlanView(repoDir, {
          ...opts,
          ...(published ? publishedChange(attempt) : {}),
          allowNewerView: true,
          snapshot: published
            ? snapshotOf(afterPolicy, publishedSha, published)
            : readPlanSnapshot(repoDir, opts),
        }),
      );
    } catch (error) {
      answer.refresh = { ok: false, code: error.code, error: error.message };
      const log = typeof opts.log === 'function' ? opts.log : console.error;
      log(
        `plan-store: published ${publishedSha}; MAIN view refresh failed: ${error.message}. Retry: node scripts/plan-store-ref.mjs refresh --main --repo ${JSON.stringify(repoDir)}`,
      );
    }
  }
  return answer;
}

function saveCheckpoint(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.tmp`;
  writeFileSync(temp, json(value));
  renameSync(temp, path);
}
/** Create-only atomic bootstrap. Prepare inventory once; checkpoint its validation every 25. */
export function importPlanStore(repoDir, opts = {}) {
  const _git = opts._git || git;
  const policy = policySnapshot(repoDir, opts);
  const checkpointPath = opts.checkpointPath || join(repoDir, '.scratch', 'plan-store-import.json');
  let checkpoint = existsSync(checkpointPath)
    ? parse(readFileSync(checkpointPath, 'utf8'), checkpointPath)
    : null;
  const sourceMasterSha = opts.sourceRef
    ? pin(repoDir, opts.sourceRef, _git)
    : checkpoint?.sourceMasterSha || policy.sha;
  const source = policySnapshot(repoDir, { ...opts, historicalRef: sourceMasterSha, fetch: false });
  if (checkpoint && checkpoint.sourceMasterSha !== sourceMasterSha)
    throw fault(
      'import-source-changed',
      'resume must use the recorded source commit or an explicit new checkpoint',
    );
  const inventoryPath = `${checkpointPath}.inventory.json`;
  const failuresPath = `${checkpointPath}.errors.json`;
  const identity = {
    schemaVersion: VERSION,
    recipeVersion: IMPORT_RECIPE_VERSION,
    sourceMasterSha,
    codeLandSha:
      opts.codeLandSha !== undefined ? opts.codeLandSha : (checkpoint?.codeLandSha ?? null),
    plansRoot: source.plansRoot,
    boardPath: source.boardPath,
  };
  let inventory;
  let errors;
  if (checkpoint?.checkpointVersion === IMPORT_CHECKPOINT_VERSION) {
    for (const [key, value] of Object.entries(identity)) {
      if (checkpoint[key] !== value)
        throw fault('import-recipe-changed', `resume ${key} differs; use a new checkpoint`);
    }
    if (!existsSync(inventoryPath))
      throw fault('malformed-checkpoint', 'prepared inventory is missing');
    const prepared = readFileSync(inventoryPath, 'utf8');
    if (hash(prepared) !== checkpoint.inventorySha256)
      throw fault('malformed-checkpoint', 'prepared inventory hash differs');
    inventory = parse(prepared, inventoryPath);
    if (json(inventory.identity) !== json(identity))
      throw fault('malformed-checkpoint', 'prepared inventory belongs to another import');
    const failures = existsSync(failuresPath)
      ? parse(readFileSync(failuresPath, 'utf8'), failuresPath)
      : null;
    // The log is persisted first. A crash before the cursor rename may leave an
    // uncommitted tail, which is discarded when resuming the last durable batch.
    errors = Array.isArray(failures) ? failures.slice(0, checkpoint.errorCount) : null;
    if (!errors || hash(json(errors)) !== checkpoint.errorsSha256)
      throw fault('malformed-checkpoint', 'failure log differs from its checkpoint');
  } else {
    // Version 1 embedded every completed record in every checkpoint. Verify that prefix
    // against the same immutable Git source before migrating; never silently discard it.
    if (
      checkpoint &&
      (checkpoint.checkpointVersion !== undefined ||
        checkpoint.schemaVersion !== VERSION ||
        !Array.isArray(checkpoint.records) ||
        !Array.isArray(checkpoint.errors))
    )
      throw fault('malformed-checkpoint', 'unsupported checkpoint shape/version');
    const records = enrichArchiveFacts(recordsFromLegacy(source), source);
    if (
      checkpoint &&
      (checkpoint.processed !== checkpoint.records.length ||
        checkpoint.processed > records.length ||
        checkpoint.records.some((r, i) => json(r) !== json(records[i])))
    )
      throw fault('malformed-checkpoint', 'checkpoint does not match its pinned source inventory');
    // Source loading and archive enrichment finish BEFORE the batch cursor starts. Persist
    // their complete result once, so a restart need not repeat that preparatory work.
    inventory = {
      identity,
      records,
      legacyFingerprint: fingerprint(source),
      sourcePlansTreeOid: String(
        _git(repoDir, ['rev-parse', `${sourceMasterSha}:${source.plansRoot}`]),
      ).trim(),
      sourceBoardBlobOid:
        source.reader.read(source.boardPath) === null
          ? null
          : String(_git(repoDir, ['rev-parse', `${sourceMasterSha}:${source.boardPath}`])).trim(),
      board: source.reader.read(source.boardPath),
    };
    const prepared = json(inventory);
    saveCheckpoint(inventoryPath, inventory);
    errors = checkpoint?.errors || [];
    saveCheckpoint(failuresPath, errors);
    checkpoint = {
      ...identity,
      checkpointVersion: IMPORT_CHECKPOINT_VERSION,
      inventorySha256: hash(prepared),
      total: records.length,
      processed: checkpoint?.processed || 0,
      errorsSha256: hash(json(errors)),
      errorCount: errors.length,
      stage: 'validate-inventory',
    };
    saveCheckpoint(checkpointPath, checkpoint);
  }
  const { records, legacyFingerprint } = inventory;
  if (
    !Array.isArray(records) ||
    !Array.isArray(errors) ||
    errors.length !== checkpoint.errorCount ||
    checkpoint.total !== records.length ||
    !Number.isInteger(checkpoint.processed) ||
    checkpoint.processed < 0 ||
    checkpoint.processed > records.length
  )
    throw fault('malformed-checkpoint', 'invalid prepared inventory cursor');
  const saveProgress = () => {
    saveCheckpoint(failuresPath, errors);
    checkpoint.errorsSha256 = hash(json(errors));
    checkpoint.errorCount = errors.length;
    saveCheckpoint(checkpointPath, checkpoint);
  };
  for (let i = checkpoint.processed; i < records.length; i++) {
    try {
      const record = records[i];
      if (
        typeof record.text !== 'string' ||
        typeof record.path !== 'string' ||
        !/^[A-Za-z0-9_-]+$/.test(record.key) ||
        !record.originalBlobOid
      )
        throw fault('invalid-import-record', `invalid prepared record ${i}`);
    } catch (error) {
      errors.push({ path: records[i]?.path, error: error.message });
    }
    checkpoint.processed = i + 1;
    if ((i + 1) % 25 === 0) {
      saveProgress();
      opts.onCheckpoint?.({
        processed: checkpoint.processed,
        total: records.length,
        checkpointPath,
      });
    }
  }
  saveProgress();
  if (errors.length) throw fault('import-errors', `see ${failuresPath}`);
  if (fingerprint(policy).digest !== legacyFingerprint.digest)
    throw fault('legacy-authority-drift', 'legacy records advanced after recorded import source');
  const manifest = {
    schemaVersion: VERSION,
    ready: Boolean(opts.ready),
    phase2Complete: false,
    stage: opts.ready ? 'ready' : 'imported',
    sourceMasterSha,
    codeLandSha: identity.codeLandSha,
    owner: opts.owner || process.env.COORD_SESSION_ID || process.env.CODEX_THREAD_ID || null,
    importedAt: new Date().toISOString(),
    plansRoot: source.plansRoot,
    boardPath: source.boardPath,
    sourcePlansTreeOid: inventory.sourcePlansTreeOid,
    sourceBoardBlobOid: inventory.sourceBoardBlobOid,
    boardPresent: inventory.board !== null,
    legacyFingerprint,
    recordKeys: records.map((r) => r.key).sort(order),
    receipts: {},
    evidence: opts.evidence || {},
  };
  let adopted = false;
  let publishedManifest = manifest;
  const result = publishToRef({
    ...opts,
    repoDir,
    ref: branch(opts.ref || PLANS_REF),
    tool: 'plan-store-import',
    message: opts.message || 'chore(coord): import authoritative plan records',
    preserveFormatting: true,
    mutate(reader) {
      if (reader.tip) {
        const winner = loadStore(reader, { allowIncomplete: true });
        if (
          winner.manifest.sourceMasterSha !== sourceMasterSha ||
          winner.manifest.legacyFingerprint.digest !== legacyFingerprint.digest
        ) {
          throw fault(
            'import-already-exists',
            'a different bootstrap won; inspect the existing manifest',
          );
        }
        adopted = true;
        publishedManifest = winner.manifest;
        return {};
      }
      return {
        [MANIFEST]: json(manifest),
        [BOARD]: inventory.board,
        [RECORD_INDEX]: indexOfRecords(records, source.plansRoot, sourceMasterSha.length),
        ...Object.fromEntries(records.map((r) => [`records/${r.key}.json`, json(r)])),
      };
    },
  });
  requirePublished(result);
  checkpoint.stage = 'published';
  checkpoint.publishedSha = result.sha;
  saveCheckpoint(checkpointPath, checkpoint);
  try {
    checkDrift(publishedManifest, policySnapshot(repoDir, opts));
  } catch (error) {
    error.publishedSha = result.sha;
    throw error;
  }
  return { ...result, adopted, manifest: publishedManifest, checkpointPath };
}

/** Explicit migration-owner reconciliation; never an implicit fallback or overwrite of live records. */
export function reconcilePlanStore(repoDir, opts = {}) {
  const policy = policySnapshot(repoDir, opts);
  const records = enrichArchiveFacts(recordsFromLegacy(policy), policy);
  return requirePublished(
    publishToRef({
      ...opts,
      repoDir,
      ref: branch(opts.ref || PLANS_REF),
      preserveFormatting: true,
      tool: 'plan-store-reconcile',
      message: opts.message || 'chore(coord): reconcile frozen legacy import',
      mutate(reader) {
        const store = loadStore(reader, { allowIncomplete: true });
        if (store.manifest.ready)
          throw fault(
            'reconcile-ready-store',
            'ready store requires deliberate per-record resolution; automatic legacy replacement refused',
          );
        const out = Object.fromEntries(store.records.map((r) => [`records/${r.key}.json`, null]));
        for (const rec of records) out[`records/${rec.key}.json`] = json(rec);
        out[RECORD_INDEX] = indexOfRecords(records, policy.plansRoot, policy.sha.length);
        out[BOARD] = policy.reader.read(policy.boardPath);
        out[MANIFEST] = json({
          ...store.manifest,
          sourceMasterSha: policy.sha,
          legacyFingerprint: fingerprint(policy),
          sourcePlansTreeOid: String(
            policy._git(repoDir, ['rev-parse', `${policy.sha}:${policy.plansRoot}`]),
          ).trim(),
          sourceBoardBlobOid:
            policy.reader.read(policy.boardPath) === null
              ? null
              : String(
                  policy._git(repoDir, ['rev-parse', `${policy.sha}:${policy.boardPath}`]),
                ).trim(),
          boardPresent: policy.reader.read(policy.boardPath) !== null,
          recordKeys: records.map((r) => r.key).sort(order),
          reconciledAt: new Date().toISOString(),
        });
        return out;
      },
    }),
  );
}
/** Ready is independent of completion; both require explicit verification evidence. */
export function updatePlanStoreManifest(
  repoDir,
  { ready, phase2Complete, evidence, ...opts } = {},
) {
  if (!evidence || !Object.keys(evidence).length)
    throw fault('evidence-required', 'manifest transitions require verification evidence');
  const policy = policySnapshot(repoDir, opts);
  return requirePublished(
    publishToRef({
      ...opts,
      repoDir,
      ref: branch(opts.ref || PLANS_REF),
      preserveFormatting: true,
      tool: 'plan-store-manifest',
      message: opts.message || 'chore(coord): record plan-store cutover progress',
      mutate(reader) {
        const { manifest } = loadStore(reader, { allowIncomplete: true });
        checkDrift(manifest, policy);
        if (phase2Complete && !(ready ?? manifest.ready))
          throw fault('incomplete-store', 'phase2Complete requires ready authority');
        return {
          [MANIFEST]: json({
            ...manifest,
            ready: ready ?? manifest.ready,
            phase2Complete: phase2Complete ?? manifest.phase2Complete,
            stage: phase2Complete ? 'complete' : ready ? 'ready' : manifest.stage,
            evidence: { ...manifest.evidence, ...evidence },
          }),
        };
      },
    }),
  );
}

/** Render only MAIN, preserving staged/foreign edits; atomic provenance enables interrupted refresh. */
function viewPath(repoDir, path) {
  const root = resolve(repoDir),
    absolute = resolve(root, path);
  const rel = relative(root, absolute);
  if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`))
    throw fault('unsafe-view-path', path);
  let entry = root;
  for (const part of rel.split(sep)) {
    entry = join(entry, part);
    try {
      if (lstatSync(entry).isSymbolicLink())
        throw fault('unsafe-view-path', `symlink in generated view path: ${path}`);
    } catch (error) {
      if (error.code === 'ENOENT') break;
      throw error;
    }
  }
  return absolute;
}

function validateTrackedViewFolders(
  repoDir,
  _git,
  policySha,
  plansRoot,
  { configuredViewFolders, mailReplyFolder },
) {
  const named = Object.entries(configuredViewFolders ?? {}).map(([key, name]) => [
    `viewFolders.${key}`,
    name,
  ]);
  if (mailReplyFolder) named.push(['mailReplyFolder', mailReplyFolder]);
  if (named.length === 0) return;
  const tracked = new Set(
    String(_git(repoDir, ['ls-tree', '-z', '--name-only', policySha, '--', `${plansRoot}/`])).split(
      '\0',
    ),
  );
  for (const [setting, name] of named) {
    if (tracked.has(`${plansRoot}/${name}`))
      throw fault('view-config', `${setting} names a tracked entry: ${name}`);
  }
}

function laneViewPath(storePath, { plansRoot, viewFolders }) {
  if (!storePath.startsWith(`${plansRoot}/`)) return storePath;
  const parts = storePath.slice(plansRoot.length + 1).split('/');
  if (parts.length < 2 || !Object.hasOwn(viewFolders, parts[0])) return storePath;
  parts[0] = viewFolders[parts[0]];
  return `${plansRoot}/${parts.join('/')}`;
}

// Plan 8642: the browsed subfolder of waiting-date for plans that come back on a cadence and never
// finish. A `heartbeatUntil:` plan repeats only until something happens, so it stays outside.
const RECURRING_FOLDER = 'recurring';
const isRecurring = (text) =>
  readHeartbeatDays(text) !== null && !readFrontmatterScalar(text, 'heartbeatUntil').trim();

// Plan 8969: the browsed folder for landed mail-request plans whose last steps up to the reply are
// left. It takes them from ready too, so the reply list is in one place. A repository that
// configures `mailReplyFolder` gives it a top-level folder (plan 9516); otherwise it is this
// subfolder of waiting-operator.
const MAIL_REPLY_FOLDER = 'mail-reply';

// The view groups only records directly in their lane folder: landed mail-request plans of ready
// and waiting-operator in the mail reply folder (plans 8969, 9516), then by epic in ready and
// in-progress (plan 6903), and under recurring/ in waiting-date (plan 8642).
function planViewPath(storePath, text, layout) {
  const { plansRoot, epicLanes, recurringLane, mailReplyLanes, mailReplyRoot } = layout;
  const lanePath = laneViewPath(storePath, layout);
  if (typeof text !== 'string' || !storePath.startsWith(`${plansRoot}/`)) return lanePath;
  const parts = storePath.slice(plansRoot.length + 1).split('/');
  if (parts.length !== 2) return lanePath;
  if (parts[0] === recurringLane && isRecurring(text))
    return `${dirname(lanePath)}/${RECURRING_FOLDER}/${parts[1]}`;
  if (mailReplyLanes.has(parts[0]) && isMailCloseoutPhase(text))
    return `${mailReplyRoot}/${parts[1]}`;
  if (!epicLanes.has(parts[0])) return lanePath;
  const epic = readPlanRecord(text).epic;
  if (!epic || epic === EPIC_NONE || !EPIC_SLUG_RX.test(epic)) return lanePath;
  return `${dirname(lanePath)}/${epic}/${parts[1]}`;
}

// plan 6577 E5: a plan view lock (or its recovery marker) idle this long is ownerless. Source:
// `MARKER_MAX_AGE_MS` in scripts/hooks/refresh-plan-view-in-background.mjs (a 15-minute worker
// cap plus 5 minutes, plan 5944); the view lock uses the same figure. File age is the identity
// check (S7): a refresh never runs this long.
const VIEW_LOCK_STALE_MS = 20 * 60_000;
const ageOf = (path) => {
  try {
    return Date.now() - statSync(path).mtimeMs;
  } catch {
    return null;
  }
};

// plan 6577 E8: set an old recovery marker aside the way coord-git's setAsideTurn does — rename
// it to a name only this process uses, re-check that what moved is still old, put it back if
// not, then remove it. A plain stat-then-rmdir could delete a marker another refresh made in
// between. Returns true when no recovery marker stands any longer.
function clearOldRecoveryMarker(recovery) {
  const age = ageOf(recovery);
  if (age === null) return true;
  if (age < VIEW_LOCK_STALE_MS) return false;
  const parked = `${recovery}.reap-${process.pid}-${Date.now()}`;
  try {
    renameSync(recovery, parked);
  } catch (error) {
    return error?.code === 'ENOENT';
  }
  const movedAge = ageOf(parked);
  if (movedAge === null || movedAge < VIEW_LOCK_STALE_MS) {
    try {
      renameSync(parked, recovery);
    } catch {
      /* a newer marker took the name: leave ours set aside, inert and uniquely named */
    }
    return !existsSync(recovery);
  }
  rmSync(parked, { recursive: true, force: true });
  return true;
}

function isAncestor(repoDir, ancestor, descendant, _git) {
  try {
    _git(repoDir, ['merge-base', '--is-ancestor', ancestor, descendant]);
    return true;
  } catch {
    return false;
  }
}

export function refreshPlanView(repoDir, opts = {}) {
  const _git = opts._git || git;
  const common = resolve(repoDir, String(_git(repoDir, ['rev-parse', '--git-common-dir'])).trim());
  const mainDir = dirname(common);
  if (resolve(repoDir).toLowerCase() !== resolve(mainDir).toLowerCase())
    return { ok: true, skipped: 'code-worktree' };
  const snapshot = opts.snapshot || readPlanSnapshot(repoDir, { ...opts, forView: true });
  if (snapshot.source !== 'plans') return { ok: true, skipped: 'legacy-authority' };
  const provenancePath = join(common, 'plan-view.json');
  const lock = join(common, 'plan-view.lock');
  const recovery = `${lock}.recovery`;
  if (existsSync(recovery) && !clearOldRecoveryMarker(recovery))
    throw fault('view-busy', 'a stale view lock is being recovered');
  try {
    mkdirSync(lock);
    if (existsSync(recovery)) {
      rmdirSync(lock);
      throw fault('view-busy', 'a stale view lock is being recovered');
    }
  } catch (cause) {
    if (cause.code !== 'EEXIST') throw cause;
    try {
      mkdirSync(recovery);
    } catch {
      throw fault('view-busy', 'another refresh is checking the view lock');
    }
    try {
      let owner;
      try {
        owner = parse(readFileSync(join(lock, 'owner.json'), 'utf8'), 'plan view lock owner');
      } catch {
        /* incomplete owner evidence: preserve */
      }
      let dead = false;
      if (owner?.hostname === hostname() && Number.isInteger(owner.pid))
        dead = isPidAlive({ pid: owner.pid, otherErrorMeans: true }) === false;
      // plan 6577: an ownerless lock, another host's, or one whose live-looking pid may be a
      // recycled one is judged by its evidence file's age (owner.json, else the directory).
      if (!dead) {
        const evidenceAge = ageOf(join(lock, 'owner.json')) ?? ageOf(lock);
        dead = evidenceAge !== null && evidenceAge >= VIEW_LOCK_STALE_MS;
      }
      if (!dead)
        throw fault(
          'view-busy',
          'another MAIN view refresh owns the lock (or its liveness is unknown)',
          { cause },
        );
      // Recovery itself is exclusive. Remove only this known owner's file and empty directory.
      rmSync(join(lock, 'owner.json'), { force: true });
      rmdirSync(lock);
      mkdirSync(lock);
    } finally {
      rmdirSync(recovery);
    }
  }
  writeFileSync(join(lock, 'owner.json'), json({ hostname: hostname(), pid: process.pid }));
  try {
    const old = existsSync(provenancePath)
      ? parse(readFileSync(provenancePath, 'utf8'), provenancePath)
      : { paths: {} };
    if (old.sha && old.sha !== snapshot.sha) {
      try {
        _git(repoDir, ['merge-base', '--is-ancestor', old.sha, snapshot.sha]);
      } catch {
        // Plan 5476 T2: a writer refreshing from the store it just published may find a sibling
        // already rendered a descendant of it. That view already shows this publication; keep it.
        if (opts.allowNewerView && isAncestor(repoDir, snapshot.sha, old.sha, _git))
          return { ok: true, skipped: 'view-newer', sha: old.sha, written: 0 };
        throw fault('stale-view-snapshot', `refusing ${snapshot.sha} after ${old.sha}`);
      }
    }
    const view = snapshot.manifest.phase2Complete
      ? timedPhase('boardView', () => boardViewIo(repoDir, snapshot, opts))
      : snapshot.io;
    const boardPath = snapshot.manifest.boardPath;
    // Plan 6083: a writer that just published on top of the very tip this view was last rendered
    // from (under the same lane settings, with no interrupted refresh pending) changed only the
    // records it names. The lane settings are the only policy input to a rendered file (the
    // lifecycle Status a lane renders); keying on the master sha instead would force a full scan
    // after every land, wiki or docs push. Every other file already shows its record, except the board and the
    // in-progress plans, whose rendered state comes from the claims. So only those are rendered
    // and compared; the full scan (6,027 files for 5 changes on 2026-11-13, 7.6 s) stays the
    // path for every other case.
    const config = snapshot.io.config();
    const { lanes } = config;
    const { configuredViewFolders, viewFolders, mailReplyFolder } = snapshot;
    // An unset name leaves the key as it was, so older and newer code share the view (plan 9516).
    const laneSettings = configuredViewFolders === undefined ? lanes : [lanes, viewFolders];
    const lanesKey = hash(json(mailReplyFolder ? { laneSettings, mailReplyFolder } : laneSettings));
    const incremental =
      Array.isArray(opts.changedPaths) &&
      Boolean(opts.baseSha) &&
      old.sha === opts.baseSha &&
      old.lanesKey === lanesKey &&
      !old.pending &&
      Boolean(old.paths);
    // Plans 6903, 8642 and 8969: ready/ and in-progress/ files sit under their epic's folder,
    // recurring waiting-date/ files under recurring/ and landed mail plans in the mail reply
    // folder, so an incremental refresh renders every record of those four lanes and re-derives
    // the whole grouped region.
    const plansRoot = snapshot.manifest.plansRoot;
    const epicLanes = new Set([lanes.ready, lanes.inProgress]);
    const groupedLanes = new Set([...epicLanes, lanes.waitingDate, lanes.waitingOperator]);
    const groupedFolders = new Set([...groupedLanes].map((lane) => viewFolders[lane]));
    if (mailReplyFolder) groupedFolders.add(mailReplyFolder);
    const layout = {
      plansRoot,
      epicLanes,
      recurringLane: lanes.waitingDate,
      mailReplyLanes: new Set([lanes.ready, lanes.waitingOperator]),
      mailReplyRoot: `${plansRoot}/${mailReplyFolder ?? `${viewFolders[lanes.waitingOperator]}/${MAIL_REPLY_FOLDER}`}`,
      viewFolders,
    };
    if (opts.snapshot)
      validateTrackedViewFolders(repoDir, _git, snapshot.policySha, plansRoot, {
        configuredViewFolders,
        mailReplyFolder,
      });
    const scope = incremental
      ? new Set([
          ...opts.changedPaths.map(norm),
          boardPath,
          ...[...groupedLanes].flatMap((status) =>
            snapshot.listPlans({ status, includeText: false }).map((r) => r.path),
          ),
        ])
      : null;
    const desired = timedPhase(
      'viewRender',
      () => {
        const rendered = snapshot
          .listPlans({ includeText: false })
          .filter((r) => !scope || scope.has(r.path))
          .map((r) => [r.path, view.read(r.path)]);
        const mapped = rendered.map(([p, text]) => [
          laneViewPath(p, layout),
          text,
          planViewPath(p, text, layout),
        ]);
        // Plan 6903 S8: ungrouped records and the board claim their view paths first; a grouped
        // record that would land on a claimed path keeps its ungrouped view path.
        const claimed = new Set(mapped.filter(([p, , to]) => to === p).map(([p]) => p));
        claimed.add(boardPath);
        const out = {};
        for (const [p, text, to] of mapped.sort((a, b) => order(a[0], b[0]))) {
          const at = to !== p && claimed.has(to) ? p : to;
          claimed.add(at);
          out[at] = text;
        }
        return out;
      },
      incremental ? 'mode=incremental' : 'mode=full',
    );
    const board = view.read(boardPath);
    if (board !== null) desired[boardPath] = board;
    // Keep the import baseline after retirement: git rm --cached leaves those
    // exact bytes on disk, and a first refresh may safely replace them.
    const baseline = snapshot.manifest.legacyFingerprint.paths;
    const staged = new Set(
      String(
        _git(repoDir, [
          'diff',
          '--cached',
          '--name-only',
          '-z',
          '--',
          snapshot.manifest.plansRoot,
          boardPath,
        ]),
      )
        .split('\0')
        .filter(Boolean),
    );
    const stagedProjections = [...staged].filter(
      (p) =>
        snapshot.ownsPath(p) ||
        isPlanProjectionPath(p, { config, plansRoot, boardPath, viewFolders, mailReplyFolder }),
    );
    const paths = [
      ...new Set(
        incremental
          ? [
              ...Object.keys(desired),
              ...[...scope].map((p) => (p === boardPath ? p : laneViewPath(p, layout))),
              ...Object.keys(old.paths || {}).filter(
                (p) =>
                  p.startsWith(`${plansRoot}/`) &&
                  groupedFolders.has(p.slice(plansRoot.length + 1).split('/')[0]),
              ),
              ...stagedProjections,
            ]
          : [
              ...Object.keys(baseline),
              ...Object.keys(old.paths || {}),
              ...Object.keys(old.pending || {}),
              ...Object.keys(desired),
              ...stagedProjections,
            ],
      ),
    ].sort(order);
    const conflicts = [];
    // Plan 5476 T4: a view file whose bytes already equal the desired bytes is never rewritten.
    // Equality is judged on the bytes themselves (never an mtime), so only real changes are written.
    // Plan 6083: an incremental refresh starts from the files the last view recorded; every path
    // it looks at below is then recorded afresh (kept with its new hash, or dropped).
    const pending = incremental ? { ...old.paths } : {};
    const unchanged = new Set();
    timedPhase(
      'viewScan',
      () => {
        for (const p of paths) {
          const absolute = viewPath(repoDir, p);
          let current = null;
          try {
            current = readFileSync(absolute, 'utf8');
          } catch (e) {
            if (e.code !== 'ENOENT') throw e;
          }
          const wanted = desired[p] === undefined ? null : hash(desired[p]);
          if (wanted !== null) pending[p] = wanted;
          else delete pending[p];
          if (current === (desired[p] ?? null)) {
            unchanged.add(p);
            continue;
          }
          const observed = current === null ? null : hash(current);
          if (observed === wanted) {
            unchanged.add(p);
            continue;
          }
          if (
            staged.has(p) ||
            (observed !== null &&
              observed !== old.paths?.[p] &&
              observed !== baseline[p] &&
              observed !== old.pending?.[p])
          )
            conflicts.push(p);
        }
      },
      `files=${paths.length}`,
    );
    if (conflicts.length)
      throw fault('view-conflict', `local/staged edits preserved: ${conflicts.join(', ')}`, {
        conflicts,
        publishedSha: snapshot.sha,
      });
    if (opts.dryRun)
      return { ok: true, dryRun: true, sha: snapshot.sha, count: Object.keys(desired).length };
    saveCheckpoint(provenancePath, { ...old, pending });
    let written = 0;
    const emptied = new Set();
    timedPhase(
      'viewWrite',
      () => {
        for (const p of paths) {
          if (unchanged.has(p)) continue;
          written += 1;
          const absolute = viewPath(repoDir, p);
          if (desired[p] === undefined) {
            if (existsSync(absolute)) rmSync(absolute);
            emptied.add(dirname(p));
          } else {
            mkdirSync(dirname(absolute), { recursive: true });
            (opts.writeText || atomicWriteTextSync)(absolute, desired[p]);
          }
        }
      },
      `files=${paths.length - unchanged.size}`,
    );
    const rootFolders = [
      ...Object.values(viewFolders),
      ...(mailReplyFolder ? [mailReplyFolder] : []),
    ];
    const laneRoots = new Set(rootFolders.map((name) => `${plansRoot}/${name}`));
    for (let folder of emptied) {
      while (folder.startsWith(`${plansRoot}/`) && !laneRoots.has(folder)) {
        try {
          rmdirSync(viewPath(repoDir, folder));
        } catch {
          // A nonempty or unavailable directory is left in place.
        }
        folder = dirname(folder);
      }
    }
    saveCheckpoint(provenancePath, {
      sha: snapshot.sha,
      policySha: snapshot.policySha,
      lanesKey,
      paths: pending,
    });
    return {
      ok: true,
      sha: snapshot.sha,
      count: Object.keys(pending).length,
      written,
      ...(incremental ? { incremental: true } : {}),
    };
  } finally {
    rmSync(join(lock, 'owner.json'));
    rmdirSync(lock);
  }
}

/** Repair only the frozen projection; authority records are left untouched. */
function restorePlanView(repoDir, opts = {}) {
  const policy = policySnapshot(repoDir, opts);
  const sha = remoteTip(repoDir, PLANS_REF, opts);
  if (!sha) throw missingAuthority();
  const { manifest } = loadStore(treeReaderAt(repoDir, sha));
  let changedPaths;
  try {
    if (checkDrift(manifest, policy) === 'retired')
      throw fault(
        'nothing-to-restore',
        'master plan/board projections are retired; refresh the ignored MAIN view instead',
      );
  } catch (error) {
    if (error.code !== 'legacy-authority-drift') throw error;
    changedPaths = error.changedPaths;
  }
  if (!changedPaths) throw fault('nothing-to-restore', 'frozen master plan view already matches');
  const diff = git(repoDir, [
    'diff',
    `${manifest.sourceMasterSha}..${policy.sha}`,
    '--',
    ...changedPaths,
  ]);
  process.stderr.write(diff);
  if (opts.dry) return { changedPaths, dry: true };
  const source = treeReaderAt(repoDir, manifest.sourceMasterSha);
  source.prefetch(changedPaths);
  const changes = Object.fromEntries(changedPaths.map((path) => [path, source.read(path)]));
  const result = requirePublished(
    publishToMaster({
      repoDir,
      changes,
      base: policy.sha,
      expectedTip: policy.sha,
      allowPlanProjection: true,
      preserveFormatting: true,
      message: 'fix(plans): restore frozen master plan view (plan-store drift repair)',
      tool: 'plan-store-restore-view',
    }),
  );
  return { changedPaths, sha: result.sha };
}

/** Public JSON bridge, shared by Python consumers and operator CLI. */
export function main(argv = process.argv.slice(2)) {
  const policyValues = ['repo', 'ref', 'policy-ref'];
  const readValues = [...policyValues, 'historical-ref', 'plans-sha'];
  const mutationValues = [...policyValues, 'message', 'expected-tip'];
  const {
    cmd: command,
    positionals: positional,
    flags,
  } = parseFlags(argv, {
    label: 'plan-store',
    subcommand: true,
    strict: {
      requireValues: true,
      usage:
        'plan-store-ref list|read <id/path>|status|import|reconcile|ready|finalize|refresh|restore-view [flags]',
      subcommands: {
        list: {
          max: 0,
          value: [...readValues, 'status'],
          boolean: ['no-fetch', 'full'],
          list: ['status'],
          // `--status --full` or a second --status would read other folders than the caller meant.
          refuseFlagValues: true,
          refuseRepeats: true,
        },
        read: { min: 1, max: 1, value: readValues, boolean: ['no-fetch', 'raw'] },
        status: { max: 0, value: policyValues, boolean: ['no-fetch'] },
        import: {
          max: 0,
          value: [
            ...mutationValues,
            'source-ref',
            'code-land-sha',
            'owner',
            'checkpoint-path',
            'evidence',
          ],
          boolean: ['ready', 'no-fetch'],
        },
        reconcile: { max: 0, value: mutationValues, boolean: ['no-fetch'] },
        ready: { max: 0, value: [...mutationValues, 'evidence'], boolean: ['no-fetch'] },
        finalize: { max: 0, value: [...mutationValues, 'evidence'], boolean: ['no-fetch'] },
        'restore-view': { max: 0, value: ['repo'], boolean: ['dry'] },
        refresh: { max: 0, value: readValues, boolean: ['main', 'dry-run', 'no-fetch'] },
      },
    },
  });
  const opts = Object.fromEntries(
    Object.entries(flags).map(([name, value]) => [
      name.replace(/-([a-z])/g, (_, c) => c.toUpperCase()),
      value,
    ]),
  );
  const requestedRepo = opts.repo || process.cwd();
  // Resolve the common Git directory from the requested checkout, including when SessionStart
  // runs in a code worktree. This explicitly targets real MAIN, never a generated code view.
  const repoDir =
    command === 'refresh' && opts.main
      ? dirname(
          resolve(
            requestedRepo,
            String(git(requestedRepo, ['rev-parse', '--git-common-dir'])).trim(),
          ),
        )
      : requestedRepo;
  if (command === 'list' && opts.status?.length === 0)
    throw fault('usage', '--status names no folder');
  enablePlanStoreTimings(`plan-store-ref ${command}`);
  if (opts.noFetch) opts.fetch = false;
  if (typeof opts.evidence === 'string') opts.evidence = parse(opts.evidence, '--evidence');
  let result;
  if (command === 'restore-view') result = restorePlanView(repoDir, opts);
  else if (command === 'refresh') result = refreshPlanView(repoDir, opts);
  else if (command === 'status') result = planStoreStatus(repoDir, opts);
  else if (command === 'import') result = importPlanStore(repoDir, opts);
  else if (command === 'reconcile') result = reconcilePlanStore(repoDir, opts);
  else if (command === 'finalize' || command === 'ready')
    result = updatePlanStoreManifest(repoDir, {
      ...opts,
      ready: true,
      phase2Complete: command === 'finalize',
    });
  else {
    const snapshot = readPlanSnapshot(repoDir, opts);
    const renderer = () => {
      const view =
        opts.historicalRef || snapshot.source !== 'plans' || !snapshot.manifest.phase2Complete
          ? snapshot.io
          : boardViewIo(repoDir, snapshot, opts);
      return (r) => r && { ...r, text: view.read(r.path) };
    };
    const base = { source: snapshot.source, sha: snapshot.sha, policySha: snapshot.policySha };
    if (command === 'list') {
      const folders = opts.status && new Set(opts.status);
      const listed = snapshot
        .listPlans({ includeText: opts.full === true })
        .filter((r) => !folders || folders.has(r.statusFolder));
      // Copy the five fields by name: a spread or JSON.stringify of a listed record opens its body.
      const row = opts.full
        ? renderer()
        : (r) => Object.fromEntries(LIST_FIELDS.map((field) => [field, r[field]]));
      result = { ...base, plans: listed.map((r) => row(r)) };
    } else if (command === 'read') {
      const plan = snapshot.readPlan(positional[0]);
      const resolved = plan && resolvePlanBase(repoDir, positional[0], { snapshot });
      if (opts.raw) {
        if (!resolved) throw fault('plan-not-found', positional[0]);
        process.stdout.write(resolved.text);
        console.error(`baseSha ${resolved.baseSha}`);
        return 0;
      }
      result = { ...base, baseSha: resolved?.baseSha, plan: renderer()(plan) };
    } else
      throw fault(
        'usage',
        'list|read <id/path>|status|import|reconcile|ready|finalize|refresh|restore-view [--repo DIR]',
      );
  }
  process.stdout.write(json(result));
  return 0;
}
