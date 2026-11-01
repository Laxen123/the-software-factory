// Plan 5448: authoritative records, pinned virtual legacy paths, import and safe MAIN view.
// Source Markdown is stored verbatim. Policy and session/support documents remain on master.
import { createHash } from 'node:crypto';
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
} from './coord-git.mjs';
import { PLANS_REF } from './coord-refs.mjs';
import { ioFromReader } from './tree-io.mjs';
import { fault, parse, isPlanStorePath } from './plan-store-paths.mjs';
export { frozenProjectionFilter, isPlanStorePath } from './plan-store-paths.mjs';
import { claimedIdOfBasename } from './plan-id-index.mjs';
import { readFrontmatterScalar } from './build-index-lib.mjs';
import { parseArchiveNote } from './index-archive-row.mjs';
import { atomicWriteTextSync } from './atomic-write.mjs';
import { parseFlags } from './parse-flags.mjs';
import { boardViewIo } from './board-view.mjs';
import { boardSessionMetadata } from './board-lib.mjs';
import { coordinationSessionId } from './coord-session-id.mjs';
import { preserveStoredStatus } from './plan-body-state.mjs';

export { PLANS_REF } from './coord-refs.mjs';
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
  const io = ioFromReader(reader);
  const cfg = io.config();
  // planStore.plansRoot is a public config extension; unknown normalizeConfig keys survive.
  const raw = reader.read('coord.config.json');
  const sourceConfig = raw === null ? {} : parse(raw, 'coord.config.json');
  const plansRoot = norm(
    opts.plansRoot || sourceConfig.planStore?.plansRoot || 'docs/superpowers/plans',
  );
  const boardPath = norm(opts.boardPath || cfg.paths.boardFile);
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
function planPaths(policy) {
  const lanes = new Set(Object.values(policy.cfg.lanes).filter((v) => typeof v === 'string'));
  const prefix = `${policy.plansRoot}/`;
  return policy.reader
    .list(policy.plansRoot, { recursive: true })
    .filter((p) => {
      const parts = p.slice(prefix.length).split('/');
      return parts.length >= 2 && lanes.has(parts[0]) && parts.at(-1).endsWith('.md');
    })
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
    ...new Set(Object.values(policy.cfg.lanes).filter((v) => typeof v === 'string')),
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
export function storedRecordText({
  previousText,
  content,
  path,
  phase2Complete,
  plansRoot,
  archiveLane,
}) {
  return previousText != null &&
    phase2Complete &&
    path.slice(plansRoot.length + 1).split('/')[0] !== archiveLane
    ? preserveStoredStatus(previousText, String(content))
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
  const paths = planPaths(policy);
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
function loadStore(reader, opts = {}) {
  return timedPhase('loadStore', () => loadStoreRecords(reader, opts));
}
function loadStoreRecords(reader, { allowIncomplete = false } = {}) {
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
  reader.prefetch(physical);
  const records = physical.map((path, i) => {
    const text = reader.read(path);
    if (text === null) throw fault('malformed-store', `manifest record missing: ${path}`);
    const rec = parse(text, path);
    if (
      rec.key !== manifest.recordKeys[i] ||
      typeof rec.text !== 'string' ||
      typeof rec.path !== 'string' ||
      typeof rec.originalPath !== 'string'
    ) {
      throw fault('malformed-store', `record invalid: ${path}`);
    }
    if (
      !rec.path.startsWith(`${manifest.plansRoot}/`) ||
      rec.path.includes('/../') ||
      rec.path.includes('\\')
    )
      throw fault('malformed-store', `record path invalid: ${path}`);
    return rec;
  });
  if (new Set(records.map((r) => r.path)).size !== records.length)
    throw fault('malformed-store', 'duplicate virtual plan paths');
  const actual = reader.list('records', { recursive: true }).sort(order);
  if (json(actual) !== json([...physical].sort(order)))
    throw fault('malformed-store', 'record inventory differs from manifest');
  const board = reader.read(BOARD);
  if (manifest.boardPresent && board === null)
    throw fault('malformed-store', 'board metadata missing');
  const sessionsText = reader.read(SESSIONS);
  const boardSessions = sessionsText === null ? null : parse(sessionsText, SESSIONS);
  if (boardSessions !== null && (typeof boardSessions !== 'object' || Array.isArray(boardSessions)))
    throw fault('malformed-store', SESSIONS);
  return { manifest, records, board, boardSessions };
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
  };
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
    boardSessions: store?.boardSessions ?? null,
    listPlans: ({ status, includeText = true } = {}) =>
      records
        .filter((r) => !status || r.statusFolder === status)
        .map((r) =>
          includeText
            ? { ...r }
            : Object.fromEntries(Object.entries(r).filter(([k]) => k !== 'text')),
        ),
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

/** Current reads pin authority and repository policy independently. Explicit history stays historical. */
export function readPlanSnapshot(repoDir, opts = {}) {
  return timedPhase('readPlanSnapshot', () => readPlanSnapshotOnce(repoDir, opts));
}
function readPlanSnapshotOnce(repoDir, opts) {
  const policy = policySnapshot(repoDir, opts);
  if (opts.historicalRef) return snapshotOf(policy, policy.sha);
  const sha = opts.plansSha
    ? pin(repoDir, opts.plansSha, opts._git || git)
    : remoteTip(repoDir, opts.ref || PLANS_REF, opts);
  if (!sha) {
    if (policy.authority) throw missingAuthority();
    return snapshotOf(policy, policy.sha);
  }
  const store = loadStore(treeReaderAt(repoDir, sha, { _git: opts._git || git }));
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
  const snapshot = readPlanSnapshot(repoDir, opts);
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

/** One CAS mutation of virtual plan paths plus complete board; mixed authority writes refuse. */
export function planStoreWrite(repoDir, options = {}) {
  return timedPhase('planStoreWrite', () => planStoreWriteOnce(repoDir, options));
}
function planStoreWriteOnce(repoDir, options) {
  const { mutate, writePlans = {}, refresh = true, receipt, ...opts } = options;
  const initial = readPlanSnapshot(repoDir, opts);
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
      mutate(reader) {
        // Plan 5476 T2: the tip this attempt reads is usually the very commit the initial snapshot
        // loaded and validated a moment ago; the same commit is the same tree, so its store is
        // reused rather than re-read. A newer tip (a sibling published) loads and validates afresh.
        const store =
          reader.tip && reader.tip === initial.sha && storeOf(initial)
            ? storeOf(initial)
            : loadStore(reader);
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
              }),
              key,
              policy,
              previous,
            ),
          );
        }
        for (const rec of store.records)
          if (!records.has(rec.key)) out[`records/${rec.key}.json`] = null;
        for (const [key, rec] of records) {
          const old = store.records.find((r) => r.key === key);
          if (json(old) !== json(rec)) out[`records/${key}.json`] = json(rec);
        }
        if (Object.keys(out).length || receipt)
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
  const snapshot = opts.snapshot || readPlanSnapshot(repoDir, opts);
  if (snapshot.source !== 'plans') return { ok: true, skipped: 'legacy-authority' };
  const provenancePath = join(common, 'plan-view.json');
  const lock = join(common, 'plan-view.lock');
  const recovery = `${lock}.recovery`;
  if (existsSync(recovery)) throw fault('view-busy', 'a stale view lock is being recovered');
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
      if (owner?.hostname === hostname() && Number.isInteger(owner.pid)) {
        try {
          process.kill(owner.pid, 0);
        } catch (error) {
          dead = error.code === 'ESRCH';
        }
      }
      if (!dead)
        throw fault(
          'view-busy',
          'another MAIN view refresh owns the lock (or its liveness is unknown)',
          { cause },
        );
      // Recovery itself is exclusive. Remove only this known owner's file and empty directory.
      rmSync(join(lock, 'owner.json'));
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
    const desired = timedPhase('viewRender', () =>
      Object.fromEntries(snapshot.listPlans().map((r) => [r.path, view.read(r.path)])),
    );
    const boardPath = snapshot.manifest.boardPath;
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
    const paths = [
      ...new Set([
        ...Object.keys(baseline),
        ...Object.keys(old.paths || {}),
        ...Object.keys(desired),
        ...[...staged].filter((p) => snapshot.ownsPath(p)),
      ]),
    ].sort(order);
    const conflicts = [];
    // Plan 5476 T4: a view file whose bytes already equal the desired bytes is never rewritten.
    // Equality is judged on the bytes themselves (never an mtime), so only real changes are written.
    const pending = {};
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
    timedPhase(
      'viewWrite',
      () => {
        for (const p of paths) {
          if (unchanged.has(p)) continue;
          written += 1;
          const absolute = viewPath(repoDir, p);
          if (desired[p] === undefined) {
            if (existsSync(absolute)) rmSync(absolute);
          } else {
            mkdirSync(dirname(absolute), { recursive: true });
            (opts.writeText || atomicWriteTextSync)(absolute, desired[p]);
          }
        }
      },
      `files=${paths.length - unchanged.size}`,
    );
    saveCheckpoint(provenancePath, {
      sha: snapshot.sha,
      policySha: snapshot.policySha,
      paths: pending,
    });
    return { ok: true, sha: snapshot.sha, count: Object.keys(desired).length, written };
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
        list: { max: 0, value: [...readValues, 'status'], boolean: ['no-fetch'] },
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
    const view =
      opts.historicalRef || snapshot.source !== 'plans' || !snapshot.manifest.phase2Complete
        ? snapshot.io
        : boardViewIo(repoDir, snapshot, opts);
    const rendered = (r) => r && { ...r, text: view.read(r.path) };
    const base = { source: snapshot.source, sha: snapshot.sha, policySha: snapshot.policySha };
    if (command === 'list')
      result = { ...base, plans: snapshot.listPlans({ status: opts.status }).map(rendered) };
    else if (command === 'read') {
      const plan = snapshot.readPlan(positional[0]);
      const resolved = plan && resolvePlanBase(repoDir, positional[0], { snapshot });
      if (opts.raw) {
        if (!resolved) throw fault('plan-not-found', positional[0]);
        process.stdout.write(resolved.text);
        console.error(`baseSha ${resolved.baseSha}`);
        return 0;
      }
      result = { ...base, baseSha: resolved?.baseSha, plan: rendered(plan) };
    } else
      throw fault(
        'usage',
        'list|read <id/path>|status|import|reconcile|ready|finalize|refresh|restore-view [--repo DIR]',
      );
  }
  process.stdout.write(json(result));
  return 0;
}
