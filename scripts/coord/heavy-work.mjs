#!/usr/bin/env node
// scripts/coord/heavy-work.mjs — plan 4295: a WARN-ONLY "crowded box" check.
//
// WHY. Plan 4249 measured a saturated local box (~99% CPU, 85 node/python/git processes) while
// bookkeeping (claims/moves/plan edits) stayed cheap. The operator ruled (2026-09-28, R1/R2,
// paraphrased): a soft cap, never a block — when a local session starts heavy work while 3 OTHER
// sessions are already doing heavy work, print one warning naming them; nothing waits, nothing is
// refused, admission is untouched. N = 3 (R2).
//
// WHAT COUNTS AS "HEAVY WORK" (S1): a run admitted through the test queue
// (scripts/coord/test-queue.mjs / scripts/queued-run.mjs), a local `done-worktree` land, and a
// frontend production build. Coord bookkeeping never counts — the census showed it is cheap.
//
// IDENTITY (S2, revised after review). A SESSION, not a process, is what the acceptance criteria
// count — a land (its own pid) spawning its own test-queue child (a DIFFERENT pid) is ONE session
// doing two things, not two sessions. (host, pid) alone cannot express that: it undercounts nothing
// but OVER-counts every land/build (each is at least two processes) and — worse — makes a land's
// own child ticket look like ANOTHER session to the land's self-exclusion, which is a false
// "3 others" as often as it is a missed dedup. The fix uses the identity the repo already threads
// through every child process via the environment: `coord-session-id.mjs`'s
// `coordinationSessionId()` (CLAUDE_CODE_SESSION_ID / CODEX_SESSION_ID / CODEX_THREAD_ID /
// GROK_SESSION_ID, or an explicit COORD_SESSION_ID override) — the SAME id a land process and every
// child it spawns share, because spawnEnv()/childEnv() inherit the ambient environment by default
// (plan 2604's scrub list is empty; only GIT_* is stripped). `sessionKeyOf` therefore prefers a
// ticket's/marker's `sessionId` field when present, and falls back to the old (host, pid) pair only
// for an entry with none — a legacy ticket from before this field existed, or a genuinely headless
// run outside any of those four env vars. In that fallback case the original limitation still
// applies: a land's own child ticket can double-count against its marker. With an id present (the
// ordinary case for every session on this box) it does not.
//
// NO IMPORT FROM test-queue.mjs, ON PURPOSE. test-queue.mjs calls into this module at its own
// admission site (see its own comment there), so an import the other way would make the two
// modules a require-cycle. Rather than lean on Node's (real, but easy to get subtly wrong) support
// for circular ES modules, this file stays a completely independent leaf: every caller that has
// tickets or the real `STALE_MS` (test-queue.mjs's own admission site does; spine.mjs/
// gates-runner.mjs import it from test-queue.mjs — a plain one-directional edge, not a cycle)
// passes it in. The two small values this file falls back to when a caller omits them (the queue
// dir, the ticket staleness window) are resolved the same way test-queue.mjs's own constants are —
// see `resolveDefaultQueueDir` below — never imported, for the same require-cycle reason; every
// production caller passes the real ones explicitly, so the fallback is for a bare/test invocation,
// never the value actually governing admission.
//
// MARKER LIVENESS is proved the SAME way test-queue.mjs proves a ticket holder live — a process
// start-time token, recorded at write time and re-checked at count time (`worktree-lock.mjs`'s
// `processStartToken`/`holderIdentity`, the primitives test-queue.mjs's own
// `makeHolderLivenessProbe` is built from; reached directly here, never through test-queue.mjs, for
// the same require-cycle reason as above) — because pidAlive ALONE cannot tell a live holder from a
// DIFFERENT process the OS later handed the same pid ("pid recycling", worktree-lock.mjs's own
// documented failure mode). A marker WITH a recorded token gets that strict proof: a mismatch or an
// unreadable CURRENT token means NOT LIVE. A marker WITHOUT one (review finding round 2, #4 —
// `selfStartToken()` can itself fail to read at write time: PowerShell missing, blocked, or just
// slow) falls back to a WEAKER, bounded proof: pid alive (cheap, no shell-out) AND still within the
// land-timeout ceiling (`LAND_TIMEOUT_CEILING_MS`) since it started — no worse a risk than the
// land-timeout guard itself already accepts for a real land.
//
// THE PROBE MUST BE CHEAP ON THE ADMISSION PATH (review round 2, #3). `processStartToken` can shell
// out (a PowerShell spawn on win32) with a DEFAULT 10 s timeout PER CALL — paid once per candidate
// marker, on the test-queue admission path, which must never wait. Three layers keep this cheap:
//   1. `computeCrowdedBox` never probes AT ALL when the answer cannot change: tickets alone already
//      reaching the threshold, or tickets + every remaining candidate marker still falling short of
//      it, both skip the marker pass entirely. A marker that dedups against an already-counted
//      ticket (or another marker sharing its session key — the land+build-share-one-pid case) is
//      merged for free, no probe, regardless of that skip — dedup is a Map lookup, never a probe.
//   2. `makeMarkerLivenessProbe` never pays for the (possibly slow) current-token read when a cheap
//      `pidAlive` (a signal-0 kill, no subprocess) already proves the pid dead.
//   3. What remains is memoized per pid within one probe's lifetime and read with a SHORT timeout
//      (`MARKER_TOKEN_READ_TIMEOUT_MS`, ~2 s, not the primitive's own 10 s default).
//
// ONE CHECK PER SESSION, NOT PER PROCESS. A land's OWN process runs `warnIfCrowded` at its start,
// then spawns test-queue children (each running it again on admission) and calls its own build gate
// in-process (which also runs it) — three-plus calls for what the acceptance criterion means as ONE
// "session starts heavy work" event. `HEAVY_WORK_CHECKED_ENV` in `process.env` (inherited by every
// spawned child, same reasoning as the session id above) is the guard: its mere PRESENCE (any
// non-empty value, review finding round 2, #1/#2) means an ancestor in THIS process tree already
// ran the real check — env vars only ever flow parent → child, never sideways to an unrelated
// session, so presence alone is sufficient and an exact-value comparison against the CALLER's own
// key was actively wrong (when no session id resolves, each child's own key is keyed by its own
// pid, which never matches the ancestor's — the guard would never fire at all). `warnIfCrowded` is
// silent, without even reading the queue dir, whenever the var is present; on a genuine first check
// it stamps its own key afterward, purely as a readable trace, never as the comparison target.
//
// FAIL-OPEN, EVERYWHERE. Every exported IO function swallows its own errors and never throws;
// `warnIfCrowded` never blocks, waits, or signals anything a caller could branch on — it prints at
// most one line to stderr, or nothing.
//
// MARKERS. A local land or a frontend production build drops a small JSON file for its own
// duration under `<queueDir>/heavy-markers/<pid>-<kind>.json` — pid, host, sessionId (when
// resolvable), startToken (when resolvable), slug/plan id, kind (`'land'|'build'`), startedAt —
// removed on exit, best-effort, including on throw (`writeHeavyMarker`/`removeHeavyMarker`). The
// filename carries BOTH pid and kind because a land and the production build it runs share ONE
// process (the build is an in-process gate step, not a spawned child) — keying by pid alone would
// make the build's own marker collide with, and its cleanup delete, the land's.

import { mkdirSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { hostname, tmpdir } from 'node:os';
import { atomicWriteJsonSync } from './atomic-write.mjs';
// A plain leaf module (no imports of its own), so reaching it directly here adds no graph weight
// and no require-cycle risk, unlike test-queue.mjs (see the header above). `pidAlive` is the cheap
// (no-subprocess) pre-filter the header's "THE PROBE MUST BE CHEAP" note describes; `processStartToken`/
// `holderIdentity` are the strict proof; `selfStartToken` is what a marker records at write time.
import { pidAlive, processStartToken, holderIdentity, selfStartToken } from './worktree-lock.mjs';
import { coordinationSessionId } from './coord-session-id.mjs';

// safeSessionId — coordinationSessionId() THROWS when two native identity env vars disagree (an
// ambiguity a production land is meant to refuse at boot, see spine.mjs's own unwrapped call) — but
// this module's whole contract is fail-open, so every read here is wrapped: an ambiguous or
// unreadable environment degrades to "no id", i.e. the (host, pid) fallback, never a throw.
export function safeSessionId(env = process.env) {
  try {
    return coordinationSessionId(env);
  } catch {
    return null;
  }
}

// resolveDefaultQueueDir — LIVE, unlike a frozen module-load-time constant (review finding xkrdji):
// read fresh on EVERY call so a test that sets TEST_QUEUE_DIR at runtime (the same override
// test-queue.mjs's own header documents) redirects the markers dir too, even though this module was
// already imported before that env write. Every production caller (test-queue.mjs's own admission
// site, spine.mjs, gates-runner.mjs) passes the real, already-resolved queue dir explicitly — this
// is only the fallback for a bare/test call that omits `dir`.
export function resolveDefaultQueueDir(env = process.env) {
  return env.TEST_QUEUE_DIR || join(tmpdir(), 'claude-test-queue');
}

export const DEFAULT_STALE_MS = 90_000; // mirrors test-queue.mjs's STALE_MS

export const CROWDED_THRESHOLD = 3; // N = 3, operator ruling R2 (plan 4295)
export const MARKERS_DIRNAME = 'heavy-markers';
// plan 4295 review finding 1webrjk (round 1), revised round 2 (#1/#2): PRESENCE, not an exact-value
// match, is the guard — see the header's ONE CHECK PER SESSION note for why an exact match against
// the caller's own key is wrong once no session id resolves.
export const HEAVY_WORK_CHECKED_ENV = 'HEAVY_WORK_CHECKED';
// review round 2 finding #3(e): the short timeout for the (possibly shell-out) current-token read
// on the admission path — the primitive's own default (worktree-lock.mjs's
// PROCESS_START_TOKEN_TIMEOUT_MS) is 10 s, sized for a land's own occasional live-holder wait, not
// for a check that must never make the test-queue admission path wait.
export const MARKER_TOKEN_READ_TIMEOUT_MS = 2_000;
// review round 2 finding #4, ceiling-source revised round 3 finding #2: the fallback proof for a
// marker with no recorded start token — the SAME "how long a land may legitimately run" ceiling
// the land arms as its own deadline (1800 s since plan 5282 — coord-config.mjs
// DEFAULTS.land.localTimeoutSeconds; plan 5397 moved it from a typed prefix into done-worktree).
// A token-less marker older than this is stale by the same standard a real land already accepts,
// whether or not its pid happens to still be alive (a leaked or recycled pid).
//
// NOT read from the config here: `coord-config.mjs`'s `loadCoordConfig` imports `coord-git.mjs`,
// which is EXACTLY the dependency test-queue.mjs's own header says must stay off the graph vitest
// configs and pytest-workers.mjs load (this file is loaded by test-queue.mjs's admission site,
// which those DO load) — reintroducing it here would reintroduce the very problem
// `worktree-lock.mjs` (not `battery-lock.mjs`) was chosen to avoid. The literal number is instead
// cross-checked by heavy-work.test.mjs (a test file, exempt from that constraint) against the
// real, config-resolved `land.localTimeoutSeconds` — so a future change to the operator ruling or
// its coord.config.json override fails that one test loudly, instead of the two numbers silently
// drifting apart.
// plan 5282: the land no longer writes a heavy-work marker at all (a land is a merge, not heavy
// work), so this ceiling only ages out a marker some older process left behind.
export const LAND_TIMEOUT_CEILING_MS = 1_800 * 1000;
// review round 3 finding #3: a small clock-skew tolerance, shared by the marker's token-less
// fallback (below) and, separately, `isLiveTicketLike`'s own upper bound (finding #4) — two
// independent uses of the same idea (a future timestamp a bit ahead of `now` is still plausible
// clock drift; one wildly in the future is not), not one shared code path.
export const CLOCK_SKEW_MS = 60_000;

// sessionKeyOf — THE session identity (S2, revised): a `sessionId` (coordinationSessionId's
// output, threaded through a ticket's/marker's own `sessionId` field) when present, else the
// (host, pid) pair test-queue.mjs's own `holderKey` uses for ticket admission — duplicated here as
// a one-line invariant rather than imported, for the require-cycle reason in the header above. The
// two branches are tagged (`'id'` vs `'hp'`) so a session id can never collide with a (host, pid)
// encoding by construction, however either is spelled.
export function sessionKeyOf({ host, pid, sessionId } = {}) {
  if (typeof sessionId === 'string' && sessionId !== '') return JSON.stringify(['id', sessionId]);
  return JSON.stringify(['hp', typeof host === 'string' ? host : '', pid]);
}

// isLiveTicketLike — the same "heartbeat within staleMs" boundary test-queue.mjs's isLiveTicket
// enforces, duplicated for the same require-cycle reason (a one-line invariant, not the meaty
// ticket-file-parsing logic scripts-module-layout.md's "don't reimplement" note is about).
//
// review round 3 finding #4: a future-dated heartbeat used to read as live unconditionally (a
// negative `now - heartbeat` always satisfies `<= staleMs`). The same defect is pre-existing in
// test-queue.mjs's REAL `isLiveTicket` — this module does not use that function (it duplicates the
// boundary rather than importing it, for the require-cycle reason above), so per this finding's own
// routing ("if heavy-work uses test-queue.mjs's isLiveTicket, fix it there; otherwise fix it in
// heavy-work.mjs") the fix lands HERE only. test-queue.mjs's own copy is untouched and behaves
// exactly as before — flagged back to the operator/coordinator as a separate, real, out-of-scope
// finding (admission-critical code, deserving its own review rather than a drive-by change here).
function isLiveTicketLike(t, now, staleMs, skewMs = CLOCK_SKEW_MS) {
  if (!t || !Number.isFinite(t.heartbeat)) return false;
  const age = now - t.heartbeat;
  return age <= staleMs && age >= -skewMs;
}

// computeCrowdedBox — the pure core (S2's shape: a function of {tickets, markers, selfSession, now,
// probe}). Never throws on well-formed input; a throwing `probe` is caught PER CANDIDATE (that
// candidate reads as not-live) rather than aborting the whole computation — the acceptance
// criterion "a throwing reader/probe is swallowed and returns silently" is enforced at both this
// layer and the warnIfCrowded wrapper below.
//   tickets — parsed test-queue tickets, e.g. from readTickets() (shape: {pid, host, heartbeat,
//             label, ...}); each is tested against `now`/`staleMs` exactly like isLiveTicket.
//   markers — parsed heavy-work markers (shape: {pid, host, slug?, kind, startedAt}); a marker
//             whose session key is not already accounted for by a ticket or another marker is
//             tested against `probe(marker)` — true keeps it, anything else (including a thrown
//             error) drops it. See the header's "THE PROBE MUST BE CHEAP" note for when a marker
//             never reaches `probe` at all.
//   selfSession — {host, pid, sessionId?} (or a pre-built sessionKeyOf string) to exclude from the
//                 count — see sessionKeyOf for how the two identify the same session.
// Returns { count, others, message } — `message` is null below `threshold` (default
// CROWDED_THRESHOLD), otherwise one line naming every other session and what it is running.
export function computeCrowdedBox({
  tickets = [],
  markers = [],
  selfSession,
  now = Date.now(),
  staleMs = DEFAULT_STALE_MS,
  skewMs = CLOCK_SKEW_MS,
  probe = () => true,
  threshold = CROWDED_THRESHOLD,
} = {}) {
  const selfKey = typeof selfSession === 'string' ? selfSession : sessionKeyOf(selfSession ?? {});
  const others = new Map(); // sessionKey -> { key, name, kinds: Set<'queue'|'land'|'build'> }

  for (const t of tickets ?? []) {
    if (!isLiveTicketLike(t, now, staleMs, skewMs)) continue;
    const key = sessionKeyOf(t);
    if (key === selfKey) continue;
    const entry = others.get(key) ?? { key, name: null, kinds: new Set() };
    entry.kinds.add('queue');
    // A ticket carries no slug — its `label` (the queue caller's own description) is the best
    // available name; a pid is the last resort, never nothing.
    entry.name ??= typeof t.label === 'string' && t.label ? t.label : `pid ${t.pid}`;
    others.set(key, entry);
  }

  // review round 2 finding #3: the FREE pass — dedup every candidate marker against what tickets
  // already proved live, or against another marker sharing its session key (the land+its own
  // in-process build sharing one pid), before ANYTHING pays for a probe. Both merges are Map
  // lookups; neither ever calls `probe`. Below the threshold this can under-report a below-message
  // entry's `kinds` (a marker whose GROUP was skipped by the guard right below never gets merged) —
  // accepted: `message` is null either way, and `others`/`count` are advisory internals only the
  // pure core's own callers (this module's tests) read directly.
  const candidateMarkers = (markers ?? []).filter((m) => m && Number.isFinite(m.pid));
  // sessionKey -> { markers: <every member of this session, for probing> }. Name and kinds are
  // derived after probing, from the LIVE members only (review round 4).
  const newGroups = new Map();
  for (const m of candidateMarkers) {
    const key = sessionKeyOf(m);
    if (key === selfKey) continue; // finding #3(b): never even group our own session for a probe
    const existing = others.get(key);
    if (existing) {
      existing.kinds.add(m.kind === 'build' ? 'build' : 'land');
      if (typeof m.slug === 'string' && m.slug) existing.name = m.slug;
      continue;
    }
    const group = newGroups.get(key) ?? { markers: [] };
    group.markers.push(m);
    newGroups.set(key, group);
  }

  // finding #3(a): with the free merges already done, decide whether the STILL-undecided groups
  // could even change the outcome — tickets alone already at/over the threshold, or tickets plus
  // every remaining new group still short of it, both mean "probing cannot change the answer".
  const skipNewProbing = others.size >= threshold || others.size + newGroups.size < threshold;
  if (!skipNewProbing) {
    for (const [key, group] of newGroups) {
      // review round 3 finding #1: a session GROUP is live if ANY of its members is — a dead
      // marker for one pid must never hide a live marker for another pid in the SAME session
      // (e.g. a stale, orphaned marker alongside the land's own current one). Probe members in
      // turn (all of them, so the name and kinds shown are the live members' own); the per-pid memo inside makeMarkerLivenessProbe keeps
      // this cheap even when several members happen to share a pid (the land+build case).
      // Review round 4: name and kinds come from LIVE members only, so a dead member's slug or
      // kind never shows in the warning. Every member is probed; the per-pid memo keeps it cheap.
      const liveMembers = group.markers.filter((cand) => {
        try {
          return probe(cand) === true;
        } catch {
          return false; // a throwing probe reads as "not live" — never propagates
        }
      });
      if (liveMembers.length === 0) continue;
      const nameSource =
        liveMembers.find((m) => typeof m.slug === 'string' && m.slug) ?? liveMembers[0];
      others.set(key, {
        key,
        name:
          typeof nameSource.slug === 'string' && nameSource.slug
            ? nameSource.slug
            : `pid ${nameSource.pid}`,
        kinds: new Set(liveMembers.map((m) => (m.kind === 'build' ? 'build' : 'land'))),
      });
    }
  }

  const list = [...others.values()];
  if (list.length < threshold) return { count: list.length, others: list, message: null };

  const kindLabel = (k) => (k === 'queue' ? 'test-queue run' : k); // 'land' / 'build' read fine as-is
  const named = list.map((o) => `${o.name} (${[...o.kinds].map(kindLabel).join('+')})`).join('; ');
  const message =
    `coord: crowded box — ${list.length} other local session(s) already doing heavy work: ` +
    `${named}. Nothing is blocked or delayed by this check — informational only ` +
    `(plan 4295, warns at ${threshold}+).`;
  return { count: list.length, others: list, message };
}

// ── the thin IO wrapper ──────────────────────────────────────────────────────────────────────────

// markerFile — the ONE place the marker filename is spelled, so writeHeavyMarker and
// removeHeavyMarker can never drift into computing it two different ways (review finding
// 1ksbrlr/1q1phk1: a land and its own in-process build share ONE pid, so the filename must also
// carry `kind` or the second write's cleanup deletes the first's marker).
function markerFile(dir, pid, kind) {
  return join(dir, MARKERS_DIRNAME, `${pid}-${kind}.json`);
}

// readMarkers — parse every marker file in `<dir>/heavy-markers/`. A missing markers dir (nothing
// has ever written one) or a half-written/corrupt file degrades to "no marker", the same
// don't-poison-the-read stance test-queue.mjs's readTickets takes for a torn ticket file.
export function readMarkers(dir = resolveDefaultQueueDir()) {
  const markersDir = join(dir, MARKERS_DIRNAME);
  let names;
  try {
    names = readdirSync(markersDir);
  } catch {
    return [];
  }
  const markers = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const parsed = JSON.parse(readFileSync(join(markersDir, name), 'utf8'));
      // STRICT (review finding 8lrjhc): a positive safe integer only. `Number(null)` and
      // `Number('')` are both 0, which `Number.isFinite` accepts — a marker with a null/empty pid
      // must never be promoted to pid 0, which is never a real process and could otherwise be
      // silently treated as "always alive" or collide with another half-written marker.
      const pid = Number(parsed.pid);
      if (!Number.isSafeInteger(pid) || pid <= 0) continue;
      markers.push({
        pid,
        host: typeof parsed.host === 'string' ? parsed.host : '',
        // STRICT: only a non-empty string is a session id / start token — the same degrade-safely
        // stance test-queue.mjs's readTickets takes for tier/startToken (a half-written or
        // foreign-shaped value must never be silently promoted into the identity S2 dedup, or the
        // liveness proof, relies on).
        sessionId:
          typeof parsed.sessionId === 'string' && parsed.sessionId !== ''
            ? parsed.sessionId
            : undefined,
        startToken:
          typeof parsed.startToken === 'string' && parsed.startToken !== ''
            ? parsed.startToken
            : undefined,
        slug: typeof parsed.slug === 'string' && parsed.slug ? parsed.slug : undefined,
        kind: parsed.kind === 'build' ? 'build' : 'land',
        startedAt: Number(parsed.startedAt),
      });
    } catch {
      continue; // half-written/corrupt — ignored, not thrown
    }
  }
  return markers;
}

// makeMarkerLivenessProbe — see the header's MARKER LIVENESS + "THE PROBE MUST BE CHEAP" notes.
//   - a foreign host is never live (defensive-only — the markers dir sits beside the queue dir,
//     which is per-machine) — the cheapest possible rejection, before any pid/token work at all.
//   - a marker WITH a recorded start token is judged strictly: the CURRENT token for its pid must
//     still match (`holderIdentity`), proved through `readCurrentToken`, which short-circuits on a
//     cheap `pidAlive` DEAD read (finding #3c) and memoizes + time-bounds the (possibly
//     shell-out) current-token read itself (finding #3d/#3e).
//   - a marker WITHOUT one (finding #4: `selfStartToken()` can itself fail at write time) falls
//     back to pid-alive (the same cheap check, never "unprovable counts as dead") AND `startedAt`
//     within `ceilingMs` of `now` — a bounded, weaker proof, never the ticket-style "just has a
//     heartbeat" leniency, but not the old "no token, so never live" refusal either.
export function makeMarkerLivenessProbe({
  _pidAlive = pidAlive,
  _startToken = processStartToken,
  hostnameFn = hostname,
  tokenTimeoutMs = MARKER_TOKEN_READ_TIMEOUT_MS,
  now = Date.now(),
  ceilingMs = LAND_TIMEOUT_CEILING_MS,
  // review round 3 finding #3: the token-less fallback's own clock-skew tolerance (see CLOCK_SKEW_MS).
  skewMs = CLOCK_SKEW_MS,
} = {}) {
  const selfHost = hostnameFn();
  // finding #3(d): memoized per pid for this probe's whole lifetime — a land and its own
  // in-process build marker share one pid, and even without that overlap, memoizing costs nothing.
  const tokenCache = new Map();
  const readCurrentToken = (pid) => {
    if (tokenCache.has(pid)) return tokenCache.get(pid);
    // finding #3(c): the cheap existence probe FIRST — a definitively dead pid never pays for the
    // (possibly shelling-out) token read at all.
    if (_pidAlive(pid) === false) {
      tokenCache.set(pid, null);
      return null;
    }
    let token;
    try {
      // finding #3(e): a short timeout, not the primitive's own 10 s default — this read must
      // never make the test-queue admission path wait.
      token = _startToken(pid, { timeoutMs: tokenTimeoutMs });
    } catch {
      token = null;
    }
    tokenCache.set(pid, token);
    return token;
  };
  return (m) => {
    if (typeof m.host === 'string' && m.host !== '' && m.host !== selfHost) return false;
    if (typeof m.startToken !== 'string' || m.startToken === '') {
      // finding #4 (round 2): the token-less fallback. finding #3 (round 3): a FUTURE startedAt
      // used to pass unconditionally — `now - startedAt` goes negative, which is always
      // `<= ceilingMs`. Require it to be no more than `skewMs` ahead of `now` (ordinary clock
      // drift between processes/hosts, not a corrupt or bogus timestamp) as well as within the
      // ceiling on the OTHER side; a non-finite value is rejected outright.
      if (_pidAlive(m.pid) === false) return false;
      if (!Number.isFinite(m.startedAt)) return false;
      const age = now - m.startedAt;
      return age <= ceilingMs && age >= -skewMs;
    }
    let identity;
    try {
      identity = holderIdentity(
        { pid: m.pid, startToken: m.startToken },
        { _startToken: readCurrentToken },
      );
    } catch {
      return false;
    }
    return identity === 'SAME';
  };
}

// warnIfCrowded — read markers, combine with the CALLER-supplied `tickets` (test-queue.mjs's own
// admission site already has them for this poll; spine.mjs/gates-runner.mjs read them fresh via
// test-queue.mjs's readTickets), compute, and print AT MOST one line to stderr. NEVER throws and
// its return value is always undefined — nothing a caller could branch a block on (the acceptance
// criterion "the helper's return never signals block").
//
// ONE CHECK PER SESSION (see the header note): a PRESENT, non-empty `env[HEAVY_WORK_CHECKED_ENV]`
// means an ancestor in this exact process tree already ran the real check, so this returns
// immediately without even reading the queue dir. On a genuine miss it does the real check and
// THEN stamps the env var with its own key (a readable trace, never the comparison target — see
// review round 2 findings #1/#2). `env` defaults to the real `process.env` (production callers
// rely on the mutation propagating to children they later spawn) and is a plain object seam for
// tests, which must never touch the real environment.
export function warnIfCrowded({
  tickets = [],
  dir = resolveDefaultQueueDir(),
  host = hostname(),
  pid = process.pid,
  // Default resolved lazily inside the try below (never at the parameter list — a caller passing
  // an explicit value, including `null`/`''` to force the (host, pid) fallback, must win over it).
  sessionId,
  now = Date.now(),
  staleMs = DEFAULT_STALE_MS,
  log = (m) => process.stderr.write(`${m}\n`),
  env = process.env,
} = {}) {
  try {
    if (typeof env[HEAVY_WORK_CHECKED_ENV] === 'string' && env[HEAVY_WORK_CHECKED_ENV] !== '') {
      return; // an ancestor in THIS process tree already checked — presence alone is proof
    }
    const selfId = sessionId !== undefined ? sessionId : safeSessionId(env);
    const selfKey = sessionKeyOf({ host, pid, sessionId: selfId });
    const markers = readMarkers(dir);
    const probe = makeMarkerLivenessProbe({ now });
    const { message } = computeCrowdedBox({
      tickets,
      markers,
      selfSession: { host, pid, sessionId: selfId },
      now,
      staleMs,
      probe,
    });
    if (message) log(message);
    env[HEAVY_WORK_CHECKED_ENV] = selfKey;
  } catch {
    /* fail open, silent — plan 4295 */
  }
}

// writeHeavyMarker / removeHeavyMarker — the live-pid marker a land or a production build drops for
// its own duration (S1/S2). Best-effort in both directions: a write failure returns null (the
// caller never blocks its land/build on it — see each call site's own try/finally) and a remove
// failure is swallowed (an orphaned marker is inert once its liveness proof — token or, absent one,
// the timeout ceiling — expires; the read side above already treats it as not-live by then).
export function writeHeavyMarker({
  dir = resolveDefaultQueueDir(),
  kind,
  slug,
  pid = process.pid,
  host = hostname(),
  // Same lazy-default reasoning as warnIfCrowded's own `sessionId` param — an explicit `null`/`''`
  // must be able to force the (host, pid) fallback rather than being overridden by a real one.
  sessionId,
  // The test seam for the recorded start token (mirrors test-queue.mjs's own `opts.startToken`):
  // `undefined` resolves the REAL token via `selfStartToken()` when `pid` is this process's own
  // (never spawns a probe for an injected foreign pid, exactly like test-queue.mjs's acquire()).
  // `selfStartToken()` can itself return null (PowerShell missing/blocked/slow) — the token is then
  // simply omitted, and makeMarkerLivenessProbe's finding-#4 fallback covers the marker instead.
  startToken,
  now = Date.now(),
} = {}) {
  try {
    const resolvedSessionId = sessionId !== undefined ? sessionId : safeSessionId();
    const resolvedStartToken =
      startToken !== undefined ? startToken : pid === process.pid ? selfStartToken() : null;
    const markersDir = join(dir, MARKERS_DIRNAME);
    mkdirSync(markersDir, { recursive: true });
    const file = markerFile(dir, pid, kind);
    atomicWriteJsonSync(file, {
      pid,
      host,
      // Both omitted entirely (never written as null/'') when unresolved, matching test-queue.mjs's
      // own landingHead/startToken convention.
      ...(typeof resolvedSessionId === 'string' && resolvedSessionId !== ''
        ? { sessionId: resolvedSessionId }
        : {}),
      ...(typeof resolvedStartToken === 'string' && resolvedStartToken !== ''
        ? { startToken: resolvedStartToken }
        : {}),
      slug,
      kind,
      startedAt: now,
    });
    return file;
  } catch {
    return null;
  }
}

// removeHeavyMarker — takes the SAME {dir, pid, kind} identity writeHeavyMarker was given, never an
// opaque returned path (review finding 1ksbrlr/1q1phk1): this is what makes it structurally
// impossible for a caller to pass the WRONG marker's path (a bare string a land and its in-process
// build could otherwise mix up) — the filename is always recomputed from the triple the caller
// already knows it wrote with.
export function removeHeavyMarker({
  dir = resolveDefaultQueueDir(),
  pid = process.pid,
  kind,
} = {}) {
  if (typeof kind !== 'string' || kind === '') return;
  try {
    unlinkSync(markerFile(dir, pid, kind));
  } catch {
    /* already gone, or never written — best-effort */
  }
}
