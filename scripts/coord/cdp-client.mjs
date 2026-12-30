// scripts/coord/cdp-client.mjs — the shared CDP transport for the multi-account automation Chrome.
//
// WHY (plan 2023): `cdp-chrome.mjs` grew a private WebSocket/Runtime.evaluate helper to read the
// logged-in account off a tab. `wake-stalls.mjs` needs the SAME transport to read `/v1/code/*` from
// a profile tab (the only path — plan 1928: those routes 404 on direct HTTP with OAuth bearers, so
// every read must ride a cookie-authed page). Extracting it once beats a second copy: one place
// owns the never-throws contract, the timeouts, and the promise-awaiting evaluate.
//
// Contract for EVERY export here: best-effort, never throws. A dead endpoint, a closed tab, a
// malformed frame, or a socket error resolves to null / [] — callers branch on the value, never on
// an exception. That is what lets a sweep over four profiles tolerate one bad tab.
//
// Endpoint: http://127.0.0.1:$CDP_PORT (9333 by default — deliberately NOT 9222, see cdp-chrome.mjs).

import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// The generic page transport (plan 4491): ONE copy, in the public coord core. Re-exported below so
// every existing importer of this module keeps its import line unchanged.
import {
  accountEmail,
  cdpJson as coreCdpJson,
  DEFAULT_CDP_PORT,
  evaluateInPage,
  evaluateOnPage as evaluate,
  pageTargets as corePageTargets,
  pollFor,
  withPage,
} from './cdp-page.mjs';

export { accountEmail, evaluateInPage, pollFor, withPage };

/** Locate the Chrome executable to launch (Windows). `CHROME_EXE` overrides; otherwise probe the
 *  standard Program Files / Program Files (x86) / %LOCALAPPDATA% install paths in that order.
 *  Throws when none exist. Exported so both launchers — cdp-chrome.mjs (the multi-account
 *  automation Chrome) and fb-watch-scrape.mjs (the chrome-fb profile) — share one copy instead of
 *  replicating the candidate list (plan 2234). Dependency-free: node builtins only. */
export function findChrome() {
  if (process.env.CHROME_EXE && existsSync(process.env.CHROME_EXE)) return process.env.CHROME_EXE;
  const local = process.env.LOCALAPPDATA;
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    local && `${local}\\Google\\Chrome\\Application\\chrome.exe`,
  ].filter(Boolean);
  for (const c of candidates) if (existsSync(c)) return c;
  throw new Error('chrome.exe not found — set CHROME_EXE to its full path.');
}

/** The automation Chrome's debug port and derived endpoint. Exported so cdp-chrome.mjs launches
 *  the browser on exactly the port this client talks to — two independent `|| '9333'` defaults
 *  would drift the moment CDP_PORT semantics changed. The default itself is the coord core's
 *  DEFAULT_CDP_PORT, so the kit's sync tool and this client agree on it too. */
export const PORT = process.env.CDP_PORT || DEFAULT_CDP_PORT;
export const ENDPOINT = `http://127.0.0.1:${PORT}`;

/** Best-effort GET of a CDP HTTP endpoint (`/json/version`, `/json/list`), bound to this
 *  client's ENDPOINT. null on any failure. The transport itself lives in scripts/coord/cdp-page.mjs. */
export function cdpJson(path, opts = {}) {
  return coreCdpJson(path, { ...opts, endpoint: ENDPOINT });
}

/** Parsed `/json/version` payload — truthy exactly when the CDP endpoint is up. */
export const getVersion = () => cdpJson('/json/version');

/** Open page targets (type === 'page') on this client's ENDPOINT; [] when the browser is down. */
export function pageTargets() {
  return corePageTargets({ endpoint: ENDPOINT });
}

// Per account. On 2026-12-29 the busiest account was opened 10 times and the next two 6 times each
// (output/reports/9344-automation-window-openers.md), so five spares, filled up again whenever the
// account comes to the front, leave at most one raised window a day for the busiest one.
export const SPARE_TABS = 5;

// One step: Chrome tells and makes tabs, a spare tab takes a page, or a launched tab shows up. The
// callers of cdp-chrome.mjs (wake-stalls.mjs, refresh-cloud-envs.mjs) stop it after 20 s: a browser
// start may take 15 of those and one step follows, or three steps follow each other. The slowest tab
// measured showed up 0.6 s after chrome.exe was started, on a heavily loaded computer (2026-12-30,
// same report).
const STEP_TIMEOUT_MS = 4000;

// Windows ignores case in a path, other systems do not.
const folderMark = (folder) =>
  encodeURIComponent(process.platform === 'win32' ? folder.toLowerCase() : folder);
const SPARE_PAGE = `${ENDPOINT}/json/version?spare-tab=`;

/** The address of a spare tab: a small page of the browser itself, holding the profile folder the
 *  tab was made in. Only this file and cdp-chrome.mjs make such tabs, and a tab cannot change
 *  profile. `code` tells one launch from another. */
export const spareTabUrl = (folder, code = 'filled') =>
  `${SPARE_PAGE}${code}:${folderMark(folder)}`;

const isSpareOf = (folder) => (tab) =>
  tab.url.startsWith(SPARE_PAGE) && tab.url.endsWith(`:${folderMark(folder)}`);

/** Take a spare tab for this process alone: a function that gives it back, or null when another
 *  process has it. Making a folder either works or fails, for two processes at the same moment too.
 *  Marks of tabs that are gone are cleared on the way. */
function claimTab(targetId, openIds, root = join(tmpdir(), `cdp-spare-tabs-${PORT}`)) {
  const forget = (id) => rmSync(join(root, id), { recursive: true, force: true });
  try {
    mkdirSync(root, { recursive: true });
    for (const old of readdirSync(root)) if (!openIds.has(old)) forget(old);
    mkdirSync(join(root, targetId));
    return () => forget(targetId);
  } catch {
    return null;
  }
}

/** The browser's page tabs, and the context id of the profile in front. */
async function readTabs(send) {
  const { targetInfos } = await send('Target.getTargets');
  const { defaultBrowserContextId: front } = await send('Target.getBrowserContexts');
  return { tabs: (targetInfos ?? []).filter((t) => t.type === 'page'), front };
}

/** A background tab in the front profile: the one profile Chrome makes tabs in on request. */
const makeTab = async (send, browserContextId, url) =>
  (await send('Target.createTarget', { url, browserContextId, background: true })).targetId ?? null;

async function fillSpares(send, contextId, folder, have) {
  for (let i = have; i < SPARE_TABS; i++) await makeTab(send, contextId, spareTabUrl(folder));
}

/** Load `url` in one tab. True once the order is given: a slow page is still an opened page. */
async function loadIn(targetId, url, { withPageFn, pageTargetsFn }) {
  const page = (await pageTargetsFn()).find((t) => t.id === targetId);
  if (!page?.webSocketDebuggerUrl) return false;
  let ordered = false;
  await withPageFn(
    page.webSocketDebuggerUrl,
    async ({ send }) => {
      const answer = send('Page.navigate', { url });
      ordered = true;
      await answer;
    },
    { timeoutMs: STEP_TIMEOUT_MS },
  );
  return ordered;
}

/**
 * Open `url` in a profile's window without raising that window (plan 9344).
 *
 * Raising an automation window pulls the operator's screen to the Automation desktop. Chrome raises
 * a window for every tab that is opened in a profile other than the one last in front: by starting
 * chrome.exe, by `window.open`, by a Ctrl+click. Two things stay quiet, and this uses only those:
 * making a background tab in the front profile (`Target.createTarget` answers "Failed to find
 * browser context" for any other one), and loading a page in a tab that already exists. The second
 * is what the spare tabs are for.
 *
 * Which profile a tab is in is never guessed from which window was in front, only read from the
 * spare tabs, see `spareTabUrl`. No step waits for a page to answer: on a loaded computer a
 * background page took more than 9 s.
 *
 * `profilePath` null means whichever profile is in front, which is where Chrome itself would open a
 * page when no profile is named. `url` null opens nothing.
 *
 * Resolves `{ status, targetId? }`: `opened`, `ready` (no url, and the profile has a window), or
 * `no-quiet-tab`, which means nothing was opened.
 */
export async function openTabInProfile(
  profilePath,
  url,
  {
    getVersionFn = getVersion,
    withPageFn = withPage,
    pageTargetsFn = pageTargets,
    claimFn = claimTab,
  } = {},
) {
  const none = { status: 'no-quiet-tab' };
  const browserWs = (await getVersionFn())?.webSocketDebuggerUrl;
  if (!browserWs) return none;
  // Both kept outside the connection's own result, so filling up the spares slowly cannot turn an
  // opened page into "nothing was opened", which would open it a second time.
  let opened = null;
  let taken = null;
  const result = await withPageFn(
    browserWs,
    async ({ send }) => {
      const { tabs, front } = await readTabs(send);
      if (!front) return none;
      if (!profilePath) {
        if (url) opened = await makeTab(send, front, url);
        return url ? none : { status: 'ready' };
      }
      const spares = tabs.filter(isSpareOf(profilePath));
      if (!spares.length) return none;
      const inFront = spares.filter((t) => t.browserContextId === front);
      if (url && inFront.length) opened = await makeTab(send, front, url);
      const openIds = new Set(tabs.map((t) => t.targetId));
      for (const { targetId } of url && !opened ? spares : []) {
        const giveBack = claimFn(targetId, openIds);
        if (giveBack) taken = { targetId, giveBack };
        if (taken) break;
      }
      if (inFront.length) await fillSpares(send, front, profilePath, inFront.length);
      return url ? none : { status: 'ready' };
    },
    { timeoutMs: STEP_TIMEOUT_MS, fallback: none },
  );
  // Only now, with the search over: the caller starts chrome.exe when this says nothing was opened, so
  // no order may still be on its way by then. For the same reason only one spare is tried.
  if (taken) {
    if (await loadIn(taken.targetId, url, { withPageFn, pageTargetsFn })) opened = taken.targetId;
    else taken.giveBack();
  }
  return opened ? { status: 'opened', targetId: opened } : result;
}

/**
 * After chrome.exe was started for `profilePath` with a `spareTabUrl` holding `code`: wait for that
 * tab, which confirms the launch, and make the profile's other spare tabs next to it. Resolves true
 * when the tab was seen. One that comes later is still a spare for the next call.
 */
export async function adoptLaunchedProfile(
  profilePath,
  code,
  { getVersionFn = getVersion, withPageFn = withPage, pollFn = pollFor } = {},
) {
  const browserWs = (await getVersionFn())?.webSocketDebuggerUrl;
  if (!browserWs) return false;
  let seen = false;
  await withPageFn(
    browserWs,
    async ({ send }) => {
      let state = null;
      const launched = await pollFn(
        async () => {
          state = await readTabs(send);
          return state.tabs.find((t) => t.url === spareTabUrl(profilePath, code));
        },
        // Asking Chrome for its tabs is cheap; this only sets how soon a launch is noticed.
        { timeoutMs: STEP_TIMEOUT_MS, intervalMs: 100 },
      );
      if (!launched) return;
      seen = true;
      if (launched.browserContextId !== state.front) return;
      const have = state.tabs.filter(isSpareOf(profilePath)).length;
      await fillSpares(send, state.front, profilePath, have);
    },
    { timeoutMs: STEP_TIMEOUT_MS },
  );
  return seen;
}

/** Collapse ONLY the reshapings a ProseMirror `contenteditable` is known to introduce (an NBSP
 *  standing in for a plain space, doubled plain spaces, `\r\n` vs `\n`, and block-boundary
 *  newlines the editor multiplies — see below) so an exact-text comparison isn't fooled by
 *  cosmetic reshaping. Deliberately NOT a substring/contains check — see the call site below for
 *  why that was the actual bug.
 *
 *  Deliberately NOT collapsing every whitespace run (newlines included) into a single SPACE
 *  (plan 3415 round-3 review): that tolerates real structural loss, not just cosmetic reshaping.
 *  `"ab"` must not compare equal to `"a\nb"`, or an unrelated stale draft satisfies the precheck.
 *
 *  Block boundaries ARE collapsed — to a single `\n`, on both sides. That rule is MEASURED,
 *  not assumed (live run against the real claude.ai composer on Chrome :9333, 2026-08-25).
 *  Inserting `"line one\nline two\n\nline four"` and reading the node back gives:
 *
 *    textContent: "line oneline twoline four"                 <- newlines DROPPED, blocks joined
 *                                                                with nothing at all
 *    innerText:   "line one\n\nline two\n\n\n\n\nline four"    <- boundaries kept, but MULTIPLIED
 *
 *  So neither read-back is byte-equal to what was inserted, and an exact compare against
 *  `textContent` is unimplementable for multi-line text: that read destroys the boundaries
 *  irrecoverably, so a perfectly good multi-line send reports `text-not-inserted`, aborts before
 *  submit, and the session is never woken — a SILENT wake failure, worse than either failure mode
 *  the earlier rounds were weighing. The call site therefore reads `innerText`, and this collapses
 *  any run of boundary whitespace to one `\n`.
 *
 *  What that gives up, deliberately: the exact COUNT of blank lines, because the editor itself does
 *  not round-trip it (the measured `\n\n\n\n\n` above is ONE blank line). Do not "fix" this back to
 *  an exact compare — it fails on the real page. */
const normalizeComposerText = (s) =>
  (s ?? '')
    .replace(/\u00a0/g, ' ') // NBSP swapped in for a plain space
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]*\n[ \t\n]*/g, '\n') // any run of block boundaries -> exactly one \n
    .replace(/^\s+|\s+$/g, '');

/** The `/v1/code/*` fetch headers, as a JS object EXPRESSION for interpolation into a page script
 *  (a STRING to splice into an `evaluate()`d expression, not a JS object itself). Identical to
 *  wake-stalls.mjs's private `API_HEADERS` literal — exported here so that file can re-wire its own
 *  copy to this one instead of carrying a second, independently-editable literal that could
 *  silently diverge (plan 3451; the re-wire itself happens in wake-stalls.mjs, out of scope here). */
export const API_HEADERS_EXPR = `{accept:'application/json','anthropic-version':'2023-06-01'}`;

/** Strict session-id extractor for a claude.ai code-session URL. The id gets interpolated into a
 *  same-origin fetch URL inside an evaluated page script (see `fetchSessionEvents` below), so it
 *  MUST pass a strict allowlist regex before ANY use — mirroring the discipline `TRIGGER_ID_RX` /
 *  `safeCursor` already apply in wake-stalls-lib.mjs to ids/tokens headed the same way. Accepts
 *  `https://claude.ai/code/<id>` (a trailing slash, query string, or hash after the id are all
 *  tolerated); rejects a bare `/code` path with no id segment at all, any non-claude.ai host, and
 *  any id that fails the regex. Never throws — a malformed or absent URL resolves to null, same as
 *  every other export in this module.
 *
 *  The id SHAPE matches `scripts/project/cloud-session-hygiene.mjs`'s own `SESSION_ID_RX`
 *  (`/^(cse|session)_[A-Za-z0-9]+$/`, plan 3451 F5) rather than inventing a third vocabulary for
 *  the same thing — this module's PREVIOUS regex (`[A-Za-z0-9_-]{8,128}`, no prefix requirement,
 *  an 8-char floor) rejected every legitimately short id (`cse_1`, which committed test fixtures
 *  emit) that cloud-session-hygiene.mjs already accepts, silently degrading the event-log tier to
 *  `unavailable` forever for such a session. A trailing length CAP is kept (unlike the borrowed
 *  regex, which has none) because this id is interpolated into a same-origin fetch URL inside an
 *  evaluated page script and must stay bounded, not just allowlisted. */
export const SESSION_ID_RX = /^(cse|session)_[A-Za-z0-9]{1,128}$/;

export function sessionIdFromUrl(u) {
  if (typeof u !== 'string' || !u) return null;
  let parsed;
  try {
    parsed = new URL(u);
  } catch {
    return null;
  }
  if (parsed.hostname !== 'claude.ai') return null;
  const m = parsed.pathname.match(/^\/code\/([^/]+)\/?$/);
  if (!m) return null;
  return SESSION_ID_RX.test(m[1]) ? m[1] : null;
}

/** Cap + default for the `/v1/code/sessions/<id>/events` `limit` query param — this value is
 *  INTERPOLATED into an evaluated page-script expression (see `eventsFetchExpr` below), so an
 *  unvalidated caller-supplied `limit` is not merely a bad read, it is a CODE-EXECUTION seam: a
 *  string like `"20');alert(1);//"` becomes literal JavaScript running in the logged-in claude.ai
 *  tab (plan 3451 review round 2, F2 — `fetchSessionEvents` validates `sessionId` but, before this
 *  fix, interpolated `limit` straight through unvalidated, and it is an EXPORTED api that
 *  `wake-stalls.mjs`'s own exported `fetchEvents` forwards to). Clamped the same way
 *  `wake-stalls.mjs`'s own `fetchSessions` already clamps its `limit` (see that function's
 *  comment) — a NaN/undefined/punctuation-bearing value collapses to `EVENTS_LIMIT_DEFAULT` instead
 *  of ever reaching the expression. The cap is sized generously above every real caller today
 *  (`fetchEvents` call sites top out at 80 — `cloud-env-lifetime.mjs`'s `EVENTS_TAIL_LIMIT` — well
 *  under this), not to the tightest value that would work: once the value is clamped to a bounded
 *  integer at all, tightening the cap further buys no additional safety. */
const EVENTS_LIMIT_CAP = 500;
const EVENTS_LIMIT_DEFAULT = 20;

/** How many events the SEND-CONFIRMATION tier reads per attempt, and how often it re-reads —
 *  deliberately NOT `EVENTS_LIMIT_DEFAULT`, and deliberately not `submitPollIntervalMs`.
 *
 *  LIVE-MEASURED (plan 3451, 2026-08-26, on :9333 against an automation profile). The events endpoint
 *  pages over events of EVERY type and only then can they be filtered to `user` rows, so the
 *  visibility of the ONE row that confirms a wake depends on how many OTHER events the session has
 *  emitted since. A woken session is the worst case there is: it immediately emits a burst of
 *  system/tool/log events. Measured on a session woken 2 minutes earlier, whose confirming `user`
 *  row sat at `sequence_num` 437 while the newest event was 517 — the SAME session, read at five
 *  limits in one pass:
 *
 *      limit= 20  ->  20 rows,  0 user rows   (confirming row INVISIBLE)
 *      limit= 40  ->  40 rows,  0 user rows   (confirming row INVISIBLE)
 *      limit= 80  ->  80 rows,  0 user rows   (confirming row INVISIBLE)
 *      limit=200  -> 200 rows,  2 user rows   (confirming row visible)
 *      limit=400  -> 400 rows,  4 user rows   (confirming row visible)
 *
 *  So at the old limit of 20 this tier could NEVER see the row it exists to look for, on the only
 *  path it serves: waking a session that then starts working promptly. It reported `absent` for a
 *  send that had genuinely DELIVERED, and the caller's retry duplicates the wake. This is the same
 *  window-fragility already recorded in `fetchSessionEvents`'s doc comment (the same session read
 *  at limit=30 and limit=40 reporting 7 and 8 user rows) — round 1 drew the right conclusion for
 *  COUNTING and missed that the confirmation poll's own limit was subject to it too.
 *
 *  200 is chosen against the measurement with headroom, not tuned to the tightest passing value,
 *  and stays under `EVENTS_LIMIT_CAP`. Reading 200 rows per attempt is affordable precisely because
 *  `fetchLeanUserEvents` projects page-side to four fields before anything crosses the CDP wire
 *  (round 2, F5) — the wire payload barely moves; only the page's own same-origin fetch grows.
 *
 *  The interval is its own number for the same reason: propagation here is measured in SECONDS
 *  (see `eventConfirmWaitMs`), so re-reading 200 rows every 400ms would issue ~75 requests per wake
 *  to buy nothing. At 2000ms it is ~15, and the worst-case added latency is one interval. */
const CONFIRM_EVENTS_LIMIT = 200;
const CONFIRM_POLL_INTERVAL_MS = 2000;
// F4 (plan 3451 review round 3): `Number(limit)` THROWS synchronously for a `Symbol`, or for an
// object whose `valueOf`/`toString` itself throws — and this whole module's contract, honored by
// every OTHER export, is "never throws, an unreadable value resolves the documented fallback
// instead". `fetchSessionEvents` calls this BEFORE ever building a promise, so a hostile/malformed
// `limit` used to abort the caller synchronously rather than resolving null like every other
// failure mode here. Wrapped so the coercion failure collapses to the same default as a merely
// NaN/undefined limit, never a throw.
const clampEventsLimit = (limit) => {
  let n;
  try {
    n = Number(limit) || EVENTS_LIMIT_DEFAULT;
  } catch {
    n = EVENTS_LIMIT_DEFAULT;
  }
  return Math.max(1, Math.min(EVENTS_LIMIT_CAP, Math.trunc(n)));
};

/** The bare fetch-call JS EXPRESSION FRAGMENT for one `/v1/code/sessions/<id>/events` read —
 *  shared by `fetchSessionEvents` (full rows) and `fetchLeanUserEvents` (F5 below, the lean
 *  projection the confirmation poll uses) so the two never hand-roll independent fetch strings that
 *  could silently drift apart. `sessionId` is trusted here — every caller has already passed it
 *  through `SESSION_ID_RX`. `limit` is trusted too — every caller has already run it through
 *  `clampEventsLimit`. */
const eventsFetchExpr = (sessionId, limit) =>
  `fetch('/v1/code/sessions/${sessionId}/events?limit=${limit}',{headers:${API_HEADERS_EXPR}})`;

/** Shared fetch + status + JSON-envelope guard, as a JS EXPRESSION FRAGMENT (F6, plan 3451 review
 *  round 3) — `fetchSessionEvents` and `fetchLeanUserEvents` both used to hand-roll their own copy
 *  of "await the fetch, check `r.ok`, parse JSON, pull out `.data`", identical up through the point
 *  where they diverge on what to DO with `d`. That duplication is exactly the shape that lets an
 *  envelope change (a new `ok` condition, a renamed field) land in one reader and not the other —
 *  now there is one place to change. `bodyExpr` is the tail-specific JS the caller supplies, given
 *  `d` as the parsed `data` field; it alone decides the return value, so this fragment makes no
 *  assumption about what `d` should look like. */
const eventsEnvelopeExpr = (sessionId, limit, bodyExpr) =>
  `(async()=>{try{const r=await ${eventsFetchExpr(sessionId, limit)};if(!r.ok)return null;` +
  `const j=await r.json();const d=j?.data;${bodyExpr}}catch(e){return null;}})()`;

/** Extract text from ONE content container (a `payload.message.content` or `payload.content`
 *  value) — a plain string is used verbatim; an array of content blocks contributes only the blocks
 *  carrying their own string `.text` (a `tool_use` block, for instance, has none and is silently
 *  skipped); anything else — no content at all, a number, an object matching neither shape —
 *  yields `''`. Shared by `eventText` below (host-side) so both candidate locations get the exact
 *  same tolerance; its page-side twin is `leanEventTextExpr` further down (kept in sync — see that
 *  constant's own comment). Never throws, matching the whole-file never-throws contract. */
function extractText(container) {
  if (typeof container === 'string') return container;
  if (Array.isArray(container)) {
    return container
      .filter((b) => typeof b?.text === 'string')
      .map((b) => b.text)
      .join('');
  }
  return '';
}

/** Extract the message TEXT from one event-log row, tolerating every shape this endpoint is known
 *  to emit (see `fetchSessionEvents`'s doc comment below for the evidence) — text sits at
 *  `payload.message.content` OR `payload.content`, either one possibly a plain string or a content-
 *  block array.
 *
 *  F3 (plan 3451 review round 3): the prior version picked `message.content ?? payload.content` —
 *  `??` only falls through when the LEFT side is `null`/`undefined`, so a row where
 *  `message.content` is merely PRESENT but EMPTY (`{}`, `[]`) kept that empty value and never looked
 *  at `payload.content`, even when the real text sat there. Try both locations and take the first
 *  that actually EXTRACTS non-empty text, not the first that is merely non-null.
 *
 *  ROUND 4 FIX (findings 2dd116, 3e73e2): `||` alone still isn't enough — it takes the left side
 *  whenever it is merely TRUTHY, and a WHITESPACE-ONLY string (`'   '`, `'\n'`) is truthy. A row
 *  whose `message.content` extracts to only whitespace kept that whitespace and `payload.content`
 *  (where the real text may sit) was never consulted. Downstream, `r.text !== ''` then passes (the
 *  whitespace string isn't empty) and the contains-check fails against `wantedText`, so a genuinely
 *  delivered row never confirms. Fix: prefer the first location that extracts text with actual
 *  non-whitespace content, via a local `pick` that returns `''` for a whitespace-only extraction so
 *  `||` falls through to the next location — this changes WHICH location wins, never the text
 *  itself (the ORIGINAL untrimmed string is what is returned; `normalizeComposerText` downstream
 *  still owns all normalization). Keep this in exact sync with the page-side twin
 *  `leanEventTextExpr`'s own `t(...)||t(...)` shaping just below — a host-only fix here would leave
 *  the production confirmation poll, which runs the page-side expression, still broken. */
function eventText(row) {
  const pick = (v) => {
    const s = extractText(v);
    return s.trim() ? s : '';
  };
  return pick(row?.payload?.message?.content) || pick(row?.payload?.content);
}

/**
 * Best-effort read of the RAW `/v1/code/sessions/<id>/events` rows for one session — this module's
 * whole-file never-throws contract, and the ONE place that fetch shape is expressed (plan 3451,
 * F6). The prior private `newestUserEventMarker` copy here, and `wake-stalls.mjs`'s own
 * `fetchEvents`, independently hand-rolled the identical fetch shape — exactly the duplication
 * that lets the two drift; `wake-stalls.mjs` is re-pointed at this export separately, out of scope
 * here (see `API_HEADERS_EXPR`'s own doc comment above).
 *
 * `wsUrlOrPage` accepts EITHER a raw CDP websocket URL (opens its own one-shot `withPage`
 * connection — the shape `wake-stalls.mjs`'s `fetchEvents` needs, since it has no open page of its
 * own) OR an already-open `page` handle (the `{ send }` object `withPage`/`evaluate` pass around —
 * the shape `sendComposerText` needs below, since it must ride the SAME connection it already holds
 * rather than opening a second one mid-send). Detected by duck-typing a `send` method, never an
 * `instanceof` check — the "page" here is a plain `{ send }` object, not a class instance.
 *
 * MEASURED row shape (live 2026-08-25 — see `sendComposerText`'s
 * event-log-confirmation-tier comment below for the incident that motivated reading this at all).
 * Rows come back NEWEST-FIRST. Each row's load-bearing fields:
 *   - `event_id` — a stable uuid (also mirrored at `payload.uuid`).
 *   - `sequence_num` — a MONOTONIC counter, delivered as a STRING (e.g. `"555"`) — compare
 *     numerically, never lexicographically.
 *   - `event_type` — `'user'` marks a row a person (or this script) sent.
 *   - `payload.message.content` — the message TEXT, on THAT particular measured row.
 *
 * THE ROW SHAPE IS NOT UNIFORM (plan 3451 review round 2, F1 — a real regression the tier's first
 * cut shipped with, having generalized from the ONE probe above). Three committed pieces of
 * evidence, all for this SAME endpoint:
 *   - `wake-stalls-lib.mjs` (~line 1917, ground truth captured live 2026-08-17 against real dead
 *     sessions): an `assistant` row's content sits at `payload.message.content[0]` as a content
 *     BLOCK (`{ type: 'tool_use', ... }`), not a plain string.
 *   - `reap-dead-claims.test.mjs` (~line 160, a production-derived fixture): a `user` row shaped
 *     `{ event_type: 'user', payload: { session_id, content: [{ type: 'text', text: 'go' }] } }` —
 *     text at `payload.content` (no `.message` layer at all) as an ARRAY of content blocks, and
 *     NEITHER `event_id` nor `sequence_num` present anywhere on the row.
 *   - The row probed live 2026-08-25 (the paragraph above) had `event_id`, `sequence_num`, AND
 *     `payload.message.content` as a plain string — a THIRD combination.
 * `eventText` above and `normalizeRow` below tolerate every combination this evidence shows: text
 * at `payload.message.content` OR `payload.content`, each either a plain string or a block array;
 * freshness keyed on `event_id`, else `sequence_num`, else `created_at` (see `confirmingUserEvent`'s
 * own doc comment). Do not narrow this back down to a single shape one probe happened to show —
 * that is exactly the mistake this paragraph documents and exists to prevent recurring.
 *
 * `limit` is CLAMPED (`clampEventsLimit`) before it is ever interpolated into the evaluated page
 * script — an unvalidated `limit` is a code-execution seam, not merely a bad read (F2, see
 * `EVENTS_LIMIT_CAP`'s own comment above).
 *
 * Returns the `data` array on a successful read (possibly empty — a session can genuinely have no
 * events in the window), or `null` on ANY failure (bad/unreadable session id, network error, a
 * non-ok HTTP response, a malformed JSON body, OR a `data` field that parsed but is not itself an
 * array — F3: `{}` and `{data:{}}` both fail `Array.isArray` and must read as UNREADABLE, never as
 * a clean empty log, which is a materially different lie a caller could act on) — never throws.
 */
export function fetchSessionEvents(wsUrlOrPage, sessionId, options) {
  // ROUND 4 FIX (findings 904dc5, bd3457, 47c164, 2ac343, 54c0e1 — the class sweep of the round-3
  // fix already applied to `wake-stalls.throwawayOuterTimeoutMs`, `const opts = options ?? {}`):
  // normalizing via a default PARAMETER (`{ limit = EVENTS_LIMIT_DEFAULT } = {}`) only fills an
  // `undefined` argument — an explicit `options: null` from a caller throws synchronously on the
  // destructuring, BEFORE this function ever gets a chance to return a promise, which violates the
  // whole-file never-throws contract this export documents (any failure resolves the documented
  // fallback, `Promise.resolve(null)`, never a throw). `options ?? {}` fills both `undefined` and
  // `null`, matching the round-3 precedent exactly.
  const opts = options ?? {};
  const limit = opts.limit ?? EVENTS_LIMIT_DEFAULT;
  // F5 (plan 3451 review round 3, injection): the id used to be VALIDATED against `SESSION_ID_RX`
  // via `String(sessionId || '')` here, then INTERPOLATED further down via `eventsFetchExpr(sessionId,
  // n)` — the ORIGINAL `sessionId`, not the validated string. A stateful object whose `toString()`
  // returns a clean id on its first call (satisfying the regex) and hostile JavaScript on its
  // SECOND call (template-literal interpolation re-invokes `toString()`) passed validation and then
  // smuggled its payload straight into the expression evaluated in the logged-in claude.ai tab.
  // `id` below is captured ONCE, as a genuine string primitive — re-stringifying a string is a
  // no-op, so nothing downstream can ever trigger a second `toString()` call on the caller's value.
  //
  // ROUND 4 FIX (same class sweep as above): `String(sessionId || '')` itself THROWS for a
  // `Symbol`, or for an object whose `toString`/`valueOf` throws — the identical class round 3
  // already fixed for the sibling `limit` argument via `clampEventsLimit`'s own try/catch. Wrapped
  // so a throwing coercion collapses to the same "unreadable id" path as an id that merely fails
  // `SESSION_ID_RX`, rather than throwing synchronously. The capture-once discipline from the
  // paragraph above is preserved exactly: `id` is still read from `sessionId` exactly ONCE, inside
  // this one try block, so nothing downstream can trigger a second `toString()`/`valueOf()` call on
  // a caller-supplied object.
  let id;
  try {
    id = String(sessionId || '');
  } catch {
    return Promise.resolve(null);
  }
  if (!SESSION_ID_RX.test(id)) return Promise.resolve(null);
  const n = clampEventsLimit(limit);
  const expr = eventsEnvelopeExpr(id, n, `return Array.isArray(d)?d:null;`);
  const isOpenPage = wsUrlOrPage && typeof wsUrlOrPage.send === 'function';
  return isOpenPage
    ? evaluate(wsUrlOrPage, expr)
    : evaluateInPage(wsUrlOrPage, expr, { timeoutMs: 30000 });
}

/** The SAME text-shape tolerance as `eventText` above, but as a JS EXPRESSION FRAGMENT for
 *  `fetchLeanUserEvents`'s page-side shaping (that function runs INSIDE the evaluated page script,
 *  which cannot call back into this module's own `eventText`). Keep the two in exact sync —
 *  cdp-client.test.mjs pins both against the same fixtures. */
const leanEventTextExpr =
  `(c)=>{if(typeof c==='string')return c;` +
  `if(Array.isArray(c))return c.filter(b=>b&&typeof b.text==='string').map(b=>b.text).join('');` +
  `return '';}`;

/** The SAME location-picking shape as `eventText`'s host-side `pick`, as a JS EXPRESSION FRAGMENT
 *  (round 4, findings 2dd116/3e73e2): `t(...)` above extracts ONE container's text; this wraps it
 *  so a whitespace-only extraction reads as `''` and the caller's `||` falls through to the other
 *  location, instead of a merely-truthy whitespace string shadowing real text sitting at
 *  `payload.content`. Kept adjacent to `leanEventTextExpr` and used at the exact same call site
 *  `eventText`'s own doc comment names, so the two never drift out of sync — a test pins both
 *  against the same fixtures (see cdp-client.test.mjs). */
const leanEventTextPickExpr = `(v)=>{const s=t(v);return s.trim()?s:'';}`;

/**
 * A LEAN read of one session's event log — `user` rows only, and only the fields the confirmation
 * poll in `sendComposerText` actually needs (`event_id` / `sequence_num` / `created_at` / the
 * extracted text) — rather than the FULL rows `fetchSessionEvents` returns (plan 3451 review round
 * 2, F5). The confirmation poll re-evaluates every `CONFIRM_POLL_INTERVAL_MS` (2s) for up to
 * `eventConfirmWaitMs` (30s default — both live-measured, see their own comments below), and wake
 * messages can be large; re-serializing up to `limit`
 * FULL rows — message content, tool payloads, everything — back across the CDP wire on every single
 * attempt is wasted work for a signal that only ever inspects four fields. Shares `eventsFetchExpr`
 * with `fetchSessionEvents` (never a second hand-rolled fetch string) — only the SHAPING differs,
 * and that shaping happens page-side (inside the evaluated script), so it is the SERIALIZED payload
 * crossing the CDP wire that shrinks, not just what this module reads out of it afterward.
 *
 * `fetchSessionEvents` itself is UNCHANGED and keeps returning full rows — every OTHER consumer
 * (`cloud-env-lifetime.mjs`, `in-progress-board.mjs`, `sync-trigger-bodies.mjs`, `wake-stalls.mjs`'s
 * own exported `fetchEvents`) still needs the whole payload shape it was already reading. This
 * function is for the confirmation poll ONLY, which is why it always rides an already-open `page`
 * (never a raw wsUrl) — it is only ever called from inside `sendComposerText`'s own `withPage`, and
 * is deliberately not exported.
 *
 * Returns an array of `{ event_id, sequence_num, created_at, event_type: 'user', text }` rows
 * (possibly empty), or `null` on any failure — matching `fetchSessionEvents`'s never-throws / F3
 * malformed-envelope contract exactly, since it shares the same fetch+parse guard. The rows this
 * returns are accepted by `normalizeRow` (and so by `eventBaseline`/`confirmingUserEvent`) the exact
 * same way a full row is — see that function's own doc comment.
 */
function fetchLeanUserEvents(page, sessionId, limit) {
  // F5: same capture-once discipline as `fetchSessionEvents` above. Every real caller already
  // passes a value straight from `sessionIdFromUrl`'s own validated return (a plain string, immune
  // to a stateful `toString()` since it comes from a regex match, not from re-stringifying a
  // caller-supplied object) — this just keeps the rule uniform rather than leaving one interpolation
  // site in the module as the unexplained exception.
  const id = String(sessionId);
  const n = clampEventsLimit(limit);
  // F3: the SAME `message.content` -> `payload.content` fallback as `eventText`'s host-side twin —
  // `||`, not `??`, so a present-but-EMPTY `message.content` ({}/[]) doesn't shadow real text
  // sitting at `payload.content`. Kept in exact sync with `eventText`/`extractText` above; a test
  // pins both against the same fixtures (see cdp-client.test.mjs).
  // ROUND 4 FIX (findings 2dd116, 3e73e2): `p(...)`, not the bare `t(...)`, decides which location
  // wins — `p` (from `leanEventTextPickExpr`) treats a whitespace-only extraction as `''` so `||`
  // falls through to `payload.content` instead of a merely-truthy whitespace string shadowing it.
  // Kept in exact sync with `eventText`'s own `pick` above; see that function's doc comment.
  const expr = eventsEnvelopeExpr(
    id,
    n,
    `if(!Array.isArray(d))return null;const t=${leanEventTextExpr};const p=${leanEventTextPickExpr};` +
      `return d.filter(x=>x?.event_type==='user').map(x=>({` +
      `event_id:x?.event_id??null,sequence_num:x?.sequence_num??null,created_at:x?.created_at??null,` +
      `event_type:'user',text:(p(x?.payload?.message?.content)||p(x?.payload?.content))` +
      `}));`,
  );
  return evaluate(page, expr);
}

/** Normalize ONE event-log row — either a FULL row from `fetchSessionEvents` (the measured
 *  production shape; text extracted via `eventText` above) or a LEAN row from
 *  `fetchLeanUserEvents` (F5 — already user-only, already carrying a pre-extracted `text` string) —
 *  into the one shape `eventBaseline`/`confirmingUserEvent` need. Both row shapes carry
 *  `event_type` / `event_id` / `sequence_num` / `created_at` under the same top-level names, so only
 *  the text extraction differs, which this function detects by whether `.text` is already a string
 *  (the lean shape) or needs computing (the full shape, via `eventText`). `sequence_num` is
 *  delivered as a STRING (see `fetchSessionEvents`'s doc comment) so it is coerced with
 *  `Number(...)` here. */
/** Coerce a field to a finite number, or `null` when the field is genuinely ABSENT (missing,
 *  `null`, `undefined`, `''`) or fails to parse — NEVER `0`/`NaN` standing in for "missing" (F1,
 *  plan 3451 review round 3). This distinction is the whole bug: `fetchLeanUserEvents`'s page-side
 *  projection writes an absent `sequence_num` as explicit `null` (`x?.sequence_num??null`), and the
 *  PRE-fix `normalizeRow` did a bare `Number(row?.sequence_num)` — `Number(null)` is `0`, a FINITE
 *  number, so a row with no sequence number at all silently looked like it had sequence number `0`.
 *  Downstream, `Number.isFinite(0)` is `true`, so `hasSeq` came out true for a row that has no
 *  sequence number, which (a) blocked the `created_at` fallback below from ever being reached (it
 *  only runs when NEITHER id nor seq is present) and (b) let two identity-less rows that both
 *  coerced to `sequenceNum: 0` compare `0 > 0`, always false — freshness could never fire. Both
 *  failure modes trace to this ONE coercion; fixing it here fixes both without touching the
 *  comparison logic below at all.
 *
 *  ROUND 4 FIX (findings 6a7a81, ac3f5f): the round-3 fix above closed `null`/`undefined`/`''`, but
 *  `Number(...)` has MORE deceptive zeros than that. `Number(false)` is `0`, `Number([])` is `0`,
 *  and `Number('   ')` (a whitespace-only string) is `0` too — all three are FINITE numbers, so a
 *  malformed `sequence_num` of `false` / `[]` / whitespace read as a real sequence number `0`
 *  instead of "absent", the exact same deceptive-zero bug on values round 3 did not enumerate. Fix:
 *  accept ONLY a `number` or a non-empty-after-trim `string` as input to `Number(...)` at all —
 *  everything else (booleans, arrays, objects, whitespace-only strings) returns `null` outright,
 *  never reaching the coercion that could manufacture a false `0`. */
const toFiniteOrNull = (v) => {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v !== 'number' && (typeof v !== 'string' || v.trim() === '')) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** Same "absent means null, never a value that happens to compare as valid" discipline for
 *  `created_at`. `Date.parse` of a genuinely missing value already yields `NaN` (not a deceptively
 *  finite number the way `Number(null)` does), so this was never the same live bug `sequenceNum` had
 *  — kept explicit anyway so every field on the normalized row shares one contract a caller can rely
 *  on without checking each field's own coercion quirks. */
const parseCreatedAtMs = (v) => {
  if (v === null || v === undefined) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
};

function normalizeRow(row) {
  return {
    isUser: row?.event_type === 'user',
    eventId: typeof row?.event_id === 'string' && row.event_id ? row.event_id : null,
    sequenceNum: toFiniteOrNull(row?.sequence_num),
    createdAtMs: parseCreatedAtMs(row?.created_at),
    text: typeof row?.text === 'string' ? row.text : eventText(row),
  };
}

/** The `event_id`s, the maximum `sequence_num`, and the maximum `created_at` (in ms) seen in a
 *  pre-send baseline read — precomputed ONCE (plan 3451 F1) rather than recomputed on every poll
 *  attempt inside `confirmingUserEvent` below, since the baseline itself never changes across the
 *  poll. `maxCreatedAtMs` is the review-round-2 addition: the row-shape evidence in
 *  `fetchSessionEvents`'s doc comment shows a row can legitimately carry NEITHER `event_id` NOR
 *  `sequence_num` at all, so freshness needs a third, always-available fallback. A row missing or
 *  malformed on any one field simply doesn't contribute to that field, rather than aborting the
 *  whole computation — this is best-effort bookkeeping, not a validator. */
function eventBaseline(rows, wantedText) {
  const ids = new Set();
  let maxSeq = null;
  let maxCreatedAtMs = null;
  // F1 (plan 3451 review round 3): whether ANY pre-send row already contained the sent text —
  // precomputed here, once, alongside the id/seq/created_at bookkeeping this function already did.
  // See `confirmingUserEvent`'s own doc comment for what this feeds: the text-novelty fallback for a
  // row that carries NONE of event_id/sequence_num/created_at at all (the exact
  // reap-dead-claims.test.mjs production shape — see `fetchSessionEvents`'s doc comment).
  let hadWantedText = false;
  for (const row of rows || []) {
    const r = normalizeRow(row);
    if (r.eventId) ids.add(r.eventId);
    if (r.sequenceNum !== null && (maxSeq === null || r.sequenceNum > maxSeq)) {
      maxSeq = r.sequenceNum;
    }
    if (r.createdAtMs !== null && (maxCreatedAtMs === null || r.createdAtMs > maxCreatedAtMs)) {
      maxCreatedAtMs = r.createdAtMs;
    }
    // ROUND 4 FIX (findings a3589a, a6683f): this must scan the SAME population `confirmingUserEvent`
    // compares against, i.e. `user` rows only. Confirmation requires a NEW `user` row whose text
    // contains the sent text, so "did this text already exist before the send" has to be judged over
    // that same population. Before this fix, an assistant/system row that merely contained the sent
    // text as a substring (an echo, a quoted repeat, anything) also set `hadWantedText`, which
    // disabled the identity-less text-novelty fallback (c) for a genuinely NEW user row carrying the
    // exact same text — the fallback's whole point. Restricting to `r.isUser` cannot open a false-
    // positive hole: a pre-send USER row that already carried the text still sets the flag exactly as
    // before, so a genuinely stale user row is still excluded from the fallback.
    if (
      r.isUser &&
      wantedText &&
      r.text !== '' &&
      normalizeComposerText(r.text).includes(wantedText)
    ) {
      hadWantedText = true;
    }
  }
  return { ids, maxSeq, maxCreatedAtMs, hadWantedText };
}

/**
 * The genuinely NEW `user`-event row (plan 3451 F1) — if any — in `rows` that proves the sent text
 * was actually delivered into THIS session's own transcript. Two requirements, BOTH mandatory:
 *
 *   (a) the row is NEW relative to `baseline` (an `eventBaseline(...)` of the PRE-send read). When
 *       the row carries an `event_id` or a `sequence_num`, freshness is an OR of the two — either
 *       signal alone is sufficient, and a row can legitimately be missing one of them. When the row
 *       carries NEITHER, freshness falls back to `created_at`: the row's timestamp must exceed the
 *       baseline's newest pre-send timestamp (an EMPTY baseline makes any parseable `created_at`
 *       count as new — vacuously true and safe, nothing existed before the send to confuse it
 *       with). This fallback is a genuinely WEAKER signal than id/sequence identity (two sends
 *       racing within the same clock-resolution second could tie), so it is used ONLY when the row
 *       has no id/sequence to check at all — never as a tiebreaker overriding an id/sequence
 *       verdict.
 *
 *       ROUND 3 FIX — the `created_at` fallback above CANNOT FIRE on the exact production row it
 *       was added for. `reap-dead-claims.test.mjs`'s committed fixture (~line 160, the real
 *       2026-08-17 incident tail) is `{ event_type: 'user', payload: { session_id, content: [{
 *       type: 'text', text: 'go' }] } }` — it has no `created_at` EITHER, so the fallback has
 *       nothing to compare. And even when a row DOES carry `created_at`, the pre-fix `normalizeRow`
 *       made the fallback unreachable regardless: `fetchLeanUserEvents` writes an absent
 *       `sequence_num` as explicit `null`, and `Number(null)` is `0` — a FINITE number — so a row
 *       with no sequence number at all looked like it HAD one (see `toFiniteOrNull`'s own comment).
 *       `hasSeq` came out true, and this fallback only ever runs when NEITHER id nor seq is
 *       present. Measured unreachable on that exact committed fixture; fixed at its source
 *       (`toFiniteOrNull`) so this comparison's OWN logic did not need to change, and the
 *       `reap-dead-claims.test.mjs` shape is now handled by (c) below instead, since it has no
 *       comparable field at all.
 *
 *   (b) its extracted TEXT (`eventText`/`normalizeRow`, tolerating every content shape documented
 *       on `fetchSessionEvents`) CONTAINS `wantedText`, compared after the SAME whitespace
 *       normalization the text-inserted precheck already applies (`normalizeComposerText` — the
 *       caller normalizes ONCE and passes the result in as `wantedText`, never a second
 *       normalizer). A substring test, not equality: the transport may wrap the composer body, but
 *       it must be the SENT text found INSIDE the event, never merely "some new user row arrived".
 *       A row whose content is a block array with no `.text`-bearing block (e.g. all `tool_use`)
 *       extracts to `''` and can never satisfy this on its own.
 *
 *   (c) TEXT-NOVELTY FALLBACK (round 3, plan 3451): when a row carries NONE of
 *       event_id/sequence_num/created_at — the actual production shape (a) above documents — (a)'s
 *       freshness test can never fire for it at all. The sent text is OURS: if no row in the
 *       pre-send baseline already contained it, then any row that now does is new BY CONSTRUCTION,
 *       no identity needed at all. This is SAFE precisely because it is gated on (b) too — a
 *       genuinely stale, unchanged row that happens to already contain the wanted text was already
 *       counted in `baseline.hadWantedText` at capture time, so this branch is false for it; it can
 *       only ever fire for a row whose CONTENT differs from every baseline row. Used strictly LAST,
 *       after (a)'s own identity-based checks, never overriding an id/sequence/created_at verdict.
 *
 * (a)/(c) alone are NOT confirmation. This tier's first cut confirmed on ANY new `user` event, keyed
 * only on a marker/count change — so a HUMAN, or a concurrent automation, sending anything ELSE
 * into the same session during the confirm window made a FAILED wake report
 * `sent-confirmed-by-event-log`: the caller never retries and the session stays dead. That is
 * exactly the false-positive class this whole tier exists to remove, reintroduced on the new
 * signal itself. Requiring the SENT text inside the new row closes it — including for (c), which
 * inherits the same (b) gate.
 *
 * F2 (round 3): `wantedText` must be non-empty. A whitespace-only send normalizes to `''`, and
 * `''` is a substring of every string — an empty needle would "confirm" against literally any
 * unrelated event with SOME text. An empty needle is not evidence; refuse outright rather than let
 * (a)/(b)/(c) ever be evaluated against it.
 *
 * Returns the confirming row, or `null` when no row in `rows` satisfies (b) and one of (a)/(c).
 * `rows` may be any array (including one identical to the baseline, or empty); a non-array resolves
 * `null` too, so a caller can pass a `fetchSessionEvents`/`fetchLeanUserEvents` result straight
 * through without its own guard.
 */
function confirmingUserEvent(rows, wantedText, baseline) {
  if (!Array.isArray(rows)) return null;
  if (!wantedText) return null; // F2 — see the doc comment above.
  return (
    rows.find((row) => {
      const r = normalizeRow(row);
      if (!r.isUser) return false;
      const hasId = r.eventId !== null;
      const hasSeq = r.sequenceNum !== null;
      const hasCreatedAt = r.createdAtMs !== null;
      // ROUND 4 FIX (finding 0a014f, the most serious of the round): a null `baseline.maxSeq`
      // (an empty pre-send log, or a window where no baseline row carried a `sequence_num` at
      // all) must count as "nothing to compare against yet", i.e. vacuously new — exactly the
      // rule the `created_at` branch just below already applies via
      // `baseline.maxCreatedAtMs === null || ...`. The pre-fix condition instead required
      // `baseline.maxSeq !== null` before EVER accepting a sequenced row as new, so a row
      // carrying ONLY a `sequence_num` (no `event_id`) against a null-max baseline fell through
      // `isNewByIdentity` as false, and the identity-less text-novelty fallback (c) can never
      // rescue it either, because `hasSeq` being true routes away from that fallback entirely.
      // A genuinely NEW, genuinely DELIVERED row was rejected outright — the confirmation tier
      // reported the wake unconfirmed, and the caller's retry sent a duplicate. Restoring
      // symmetry with the `created_at` branch (not inventing a new rule) fixes it.
      const isNewByIdentity =
        hasId || hasSeq
          ? (hasId && !baseline.ids.has(r.eventId)) ||
            (hasSeq && (baseline.maxSeq === null || r.sequenceNum > baseline.maxSeq))
          : hasCreatedAt &&
            (baseline.maxCreatedAtMs === null || r.createdAtMs > baseline.maxCreatedAtMs);
      // (c) above — checked only when NONE of the three identity signals exist, i.e. cheaply, off
      // fields already read; a row `isNewByIdentity` already rejected short-circuits here on the
      // `||` and never falls through to it.
      const isNew =
        isNewByIdentity || (!hasId && !hasSeq && !hasCreatedAt && !baseline.hadWantedText);
      if (!isNew) return false;
      // F6: `normalizeComposerText(r.text)` — real regex work — never runs for a row `isNew`
      // already rejected above; a poll re-evaluating every `CONFIRM_POLL_INTERVAL_MS` must not
      // re-normalize up to `CONFIRM_EVENTS_LIMIT` rows' worth of text on every attempt when the
      // freshness check alone already answers most of them.
      return r.text !== '' && normalizeComposerText(r.text).includes(wantedText);
    }) || null
  );
}

/**
 * Drive a tab to `url`, wait for the prompt composer, type `text` into it, and (unless
 * `submit: false`) press Enter.
 *
 * This deliberately drives the SAME surface a human uses instead of POSTing to a private endpoint:
 * the `/v1/code/*` write routes are undocumented and unversioned for us, whereas the composer is
 * the path the 2026-07-18 manual wakes actually took. The composer is a ProseMirror
 * `[contenteditable="true"]`, so text goes in via `Input.insertText` (a real input event ProseMirror
 * honors) after focusing it — assigning `.textContent` would leave ProseMirror's document model
 * empty and submit nothing.
 *
 * `submit: false` types WITHOUT sending, which is how this path is verified without disturbing a
 * live session. Returns `{ ok, stage, typed, eventLog }`; `eventLog` is `'confirmed' | 'absent' |
 * 'unavailable'` on every post-submit verdict (see the event-log confirmation tier inside the
 * function body for what each means). After a submit attempt `stage` is one of:
 *   - `sent-confirmed-by-event-log` — the STRONGEST verdict: a same-origin read of the session's
 *     own event log saw a genuinely NEW `user` event whose OWN TEXT contains what was sent (plan
 *     3451 F1 — a new event alone is not enough; see the tier's own comment below for why). This
 *     tier is consulted BEFORE the fallback-click decision below (plan 3451 F2), so a confirmed
 *     verdict here is reached and returned WITHOUT ever risking a duplicate-submit click. Outranks
 *     both DOM signals below whenever it fires.
 *   - `submit-unconfirmed-no-new-user-event` — the event log read cleanly but saw no NEW event
 *     whose text matches what was sent.
 *   - `still-in-composer` — text is still sitting in the composer, unsent; the ONLY stage a caller
 *     treats as safe to retry. Reached either from a readable event log that agrees (composer still
 *     populated) or, when the event log is unavailable, from the DOM signals alone.
 *   - `sent-event-log-unavailable` / `sent-composer-cleared-turn-counter-uninformative-event-log-unavailable`
 *     — the two DOM-only "probably sent" verdicts, ONLY reached when no session id could be
 *     derived or the event log itself could not be read; suffixed so a caller can never mistake a
 *     DOM-only guess for one the event log actually confirmed.
 *   - `cleared-no-turn` — DOM-only, event log unavailable: composer cleared but the turn counter
 *     never moved. Genuinely ambiguous.
 *   - `post-enter-unreadable` (every post-Enter read failed — genuinely unknown), `click-attempt-
 *     unreadable` (the fallback click's own eval was unreadable, so whether it fired at all is
 *     unknown — the click may have already sent the message), or `post-click-unreadable` (the
 *     fallback button was clicked but every read after it failed — the click may have already sent
 *     the message, so this is genuinely unknown too).
 *
 * The outer `timeoutMs` DERIVES from the inner poll budgets rather than being an independent
 * number: it must comfortably exceed composerWaitMs + both submitWaitMs windows + the event-log
 * confirmation window + the pre-Enter state retry budget (plan 3451 F4), or a slow tab can blow
 * the outer timer AFTER Enter was already dispatched — reported as a failure, re-run by the
 * operator, and the session gets woken twice. See `composerOuterTimeoutMs` below for the exact
 * derivation, which is kept TIGHT rather than generous — this module is itself wrapped by a
 * caller-side outer budget it knows nothing about.
 */

/** Buffer added on top of the composer/submit poll windows in `composerOuterTimeoutMs`, covering
 *  the handful of un-polled CDP round trips in between (`Page.enable`, `Page.navigate`, focus,
 *  `Input.insertText`, the text-inserted read) plus ordinary network jitter.
 *
 *  Kept deliberately TIGHT: `sendComposerText` is wrapped by a caller-side outer budget it knows
 *  nothing about (today, `wake-stalls.mjs`'s fixed `THROWAWAY_OUTER_TIMEOUT_MS = 80000`, plus that
 *  caller's own ~5s of target-setup latency before the send even starts). Plan 3415 review found
 *  the PREVIOUS 30000ms buffer — combined with the `submitWaitMs * 2` this module waits (one
 *  settle window before the fallback click, one after) — left the derived default at 76000ms,
 *  i.e. as little as ~-1000ms of headroom under that caller's ceiling once its setup latency is
 *  counted: a legitimately slow tab could blow the CALLER's outer timer after Enter was already
 *  dispatched, and `sendFromThrowawayTarget`'s early-capture fix (plan 3395) cannot save that case
 *  — it only ever sees a verdict that resolved BEFORE the caller's own timer fired. This buffer
 *  was cut to restore real headroom; the cross-module coupling itself stays undocumented in code
 *  and is tracked in `docs/handoff/infra-debt.md`. */
const DEFAULT_OUTER_TIMEOUT_BUFFER_MS = 15000;

/** Bounded retry budget for the pre-Enter state read (plan 3451 F4) — see the retry loop's own
 *  call-site comment in `sendComposerText` for why a single transient read failure must not
 *  permanently poison the turn counter for the whole attempt. Kept cheap: a handful of quick
 *  attempts (5 at the default 200ms interval), not a full poll window. Module-level so
 *  `composerOuterTimeoutMs`'s default derivation below and the actual retry loop can never drift
 *  from each other — both read the SAME constant rather than one hand-duplicating the other's
 *  number. */
const PRE_ENTER_STATE_RETRY_BUDGET_MS = 1000;
// Page-side expression yielding the composer editor node. Live read of claude.ai 2026-10-25 (Swedish
// locale, via CDP): the editor is `<div contenteditable="true" role="textbox" data-testid="code-prompt-input"
// aria-label="Prompt" class="tiptap ProseMirror">`, so prefer the testid and keep the generic fallback.
const COMPOSER_QUERY = `(document.querySelector('[data-testid="code-prompt-input"]')||document.querySelector('[contenteditable="true"]'))`;
const PRE_ENTER_STATE_RETRY_INTERVAL_MS = 200;

// plan 5202: ONE send-control lookup + ONE enabled-state check, shared by the readiness wait and the
// fallback click (they used to keep two diverging selector lists). Both are self-contained so they can
// be embedded in a page expression via `.toString()` AND unit-tested in Node against a fake DOM.
// Scoped to the composer first (its form, then each ancestor up from the editor) so a lookalike button
// elsewhere on the page is never picked; `code-prompt-send` leads. There is NO document-wide fallback:
// the walk stops at the body/root, and no match in the composer's own container is `null`.
export function findSendControl(editor, doc) {
  const sel =
    'button[data-testid="code-prompt-send"],button[type="submit"],button[aria-keyshortcuts="Enter"],button[data-testid="send-button"],button[aria-label="Send message"],button[aria-label="Send"]';
  const within = (root) =>
    root &&
    (root.querySelector('button[data-testid="code-prompt-send"]') ||
      root.querySelector('button[type="submit"]') ||
      root.querySelector(sel));
  const inForm = within(editor?.closest('form'));
  if (inForm) return inForm;
  for (let a = editor?.parentElement; a; a = a.parentElement) {
    if (a === doc || a === doc?.body || a === doc?.documentElement) break;
    const b = within(a);
    if (b) return b;
  }
  return null;
}
export function sendControlEnabled(b) {
  return !(
    b.disabled ||
    b.getAttribute('aria-disabled') === 'true' ||
    b.hasAttribute('data-disabled')
  );
}
const SEND_CONTROL_JS = `${findSendControl.toString()};${sendControlEnabled.toString()};`;

/** How long `sendComposerText` waits for the send control to become enabled before pressing Enter.
 *  OBSERVED 2026-10-25 (claude.ai web UI, plan 5202): messaging a SLEEPING cloud session starts its
 *  environment; the Environment panel shows "connecting" and the send button is not interactive
 *  until the environment is up, so Enter typed into the composer did nothing and the draft stayed
 *  behind. A cold environment start takes roughly 30-90s, so the default sits inside that range;
 *  a warm session enables the button at once and pays nothing. Folded into
 *  `composerOuterTimeoutMs` so the outer timer cannot fire while this wait is still legitimate. */
const DEFAULT_SEND_ENABLED_WAIT_MS = 60000;
const SEND_ENABLED_POLL_INTERVAL_MS = 1000;

/** The derived outer timeout for one `sendComposerText` call: comfortably exceeds every poll
 *  window it waits on (the composer appearing, up to two Enter/click settle windows, the
 *  event-log confirmation poll, and — plan 3451 F4 — the pre-Enter state retry) so the outer timer
 *  never fires while a poll is still legitimately running. Exported so a test can pin the default
 *  numbers against a known caller ceiling without duplicating the formula.
 *
 *  Arithmetic at the defaults: 30000 (composerWaitMs) + 8000*2 (submitWaitMs, two settle windows)
 *  + 30000 (eventConfirmWaitMs) + 1000 (preEnterStateRetryBudgetMs) + 15000
 *  (DEFAULT_OUTER_TIMEOUT_BUFFER_MS) + 60000 (sendEnabledWaitMs, plan 5202) = 152000ms. The one caller today, wake-stalls.mjs's
 *  `sendFromThrowawayTarget`, DERIVES its own outer budget from this function (plan 3451 review
 *  round 1) and adds its named target/account poll budgets plus a setup slack on top, so the
 *  caller's ceiling can no longer fall below what it must cover no matter how these defaults move.
 *  It used to hold a hardcoded `THROWAWAY_OUTER_TIMEOUT_MS = 80000` that a test kept honest by
 *  grepping this file's source TEXT; both are gone. Folding every one of these budgets INTO this
 *  derivation (rather than leaving any of them purely additive and uncounted on top of the caller's
 *  budget) is what keeps that headroom honest instead of silently eating into the buffer plan 3415
 *  fought to restore — see `DEFAULT_OUTER_TIMEOUT_BUFFER_MS`'s own comment just above for why that
 *  margin matters. */
export function composerOuterTimeoutMs({
  composerWaitMs = 30000,
  submitWaitMs = 8000,
  // LIVE-MEASURED (plan 3451, 2026-08-26, three real sends on :9333 against an automation profile):
  // 6000 was TOO SHORT and produced a FALSE `submit-unconfirmed-no-new-user-event` on a send that
  // had genuinely DELIVERED. The row does not appear in the session's own event log the instant
  // Enter lands: on a cold session the confirming `user` row showed up well past the 6s window, and
  // the same send re-run with a 30s window confirmed in 13.9s and 17.8s end-to-end (that total
  // INCLUDES opening the throwaway tab, waiting for the composer, and typing, so the post-Enter
  // propagation alone is smaller — but comfortably over 6s). Four rounds of code review passed the
  // 6000 clean; only a run caught it, which is the whole point of the stopping rule in
  // docs/coord/review.md. The cost of the larger window is paid ONLY on a genuinely
  // unconfirmed send (the poll returns the instant it sees the row), and the harm it prevents is the
  // one this plan exists to remove: a delivered wake reported not-sent, whose retry duplicates the
  // message into a live session.
  eventConfirmWaitMs = 30000,
  preEnterStateRetryBudgetMs = PRE_ENTER_STATE_RETRY_BUDGET_MS,
  sendEnabledWaitMs = DEFAULT_SEND_ENABLED_WAIT_MS,
} = {}) {
  return (
    composerWaitMs +
    sendEnabledWaitMs +
    submitWaitMs * 2 +
    eventConfirmWaitMs +
    preEnterStateRetryBudgetMs +
    DEFAULT_OUTER_TIMEOUT_BUFFER_MS
  );
}

export async function sendComposerText(wsUrl, url, text, options) {
  // ROUND 4 FIX (findings 904dc5, bd3457, 47c164, 2ac343, 54c0e1 — same class sweep as
  // `fetchSessionEvents` above, itself the sweep of the round-3 fix already applied to
  // `wake-stalls.throwawayOuterTimeoutMs`, `const opts = options ?? {}`): a default PARAMETER
  // (`{ ... } = {}`) only fills an `undefined` argument, never an explicit `options: null` — that
  // used to reject this function's returned promise with a raw TypeError instead of resolving the
  // documented `{ ok: false, stage, typed: null }` fallback shape every OTHER failure mode here
  // returns (a caller `await`ing this function gets a thrown exception at the await site on a
  // rejected promise, which is exactly the "throws" this whole-file never-throws contract forbids,
  // even though the synchronous call itself does not throw for an async function). `options ?? {}`
  // fills both `undefined` and `null`, matching the round-3/round-4 precedent exactly.
  const opts = options ?? {};
  const {
    submit = true,
    composerWaitMs = 30000,
    submitWaitMs = 8000,
    submitPollIntervalMs = 400,
    // LIVE-MEASURED (plan 3451, 2026-08-26, three real sends on :9333 against an automation profile):
    // 6000 was TOO SHORT and produced a FALSE `submit-unconfirmed-no-new-user-event` on a send that
    // had genuinely DELIVERED. The row does not appear in the session's own event log the instant
    // Enter lands: on a cold session the confirming `user` row showed up well past the 6s window, and
    // the same send re-run with a 30s window confirmed in 13.9s and 17.8s end-to-end (that total
    // INCLUDES opening the throwaway tab, waiting for the composer, and typing, so the post-Enter
    // propagation alone is smaller — but comfortably over 6s). Four rounds of code review passed the
    // 6000 clean; only a run caught it, which is the whole point of the stopping rule in
    // docs/coord/review.md. The cost of the larger window is paid ONLY on a genuinely
    // unconfirmed send (the poll returns the instant it sees the row), and the harm it prevents is the
    // one this plan exists to remove: a delivered wake reported not-sent, whose retry duplicates the
    // message into a live session.
    eventConfirmWaitMs = 30000,
    sendEnabledWaitMs = DEFAULT_SEND_ENABLED_WAIT_MS,
    sendEnabledPollIntervalMs = SEND_ENABLED_POLL_INTERVAL_MS,
    preEnterStateRetryBudgetMs = PRE_ENTER_STATE_RETRY_BUDGET_MS,
    timeoutMs,
  } = opts;
  const outerMs =
    timeoutMs ??
    composerOuterTimeoutMs({
      composerWaitMs,
      submitWaitMs,
      eventConfirmWaitMs,
      sendEnabledWaitMs,
      preEnterStateRetryBudgetMs,
    });
  const FAIL = (stage) => ({ ok: false, stage, typed: null });
  // F3 (plan 3451): capture the verdict the MOMENT it is reached, one layer down from the same
  // pattern wake-stalls.mjs's `sendFromThrowawayTarget` already uses (plan 3395 review r6) —
  // `withPage`'s own `fallback` resolves whenever the socket closes/errors or its outer timer
  // fires, and that REPLACES whatever the callback below was about to return, even when the
  // callback had already reached a genuine, completed verdict (most dangerously the
  // event-log-confirmed one: a transport hiccup arriving right after delivery was confirmed would
  // otherwise demote a SUCCESSFUL send to `page-unreachable` and invite a duplicate resend).
  // `capture()` wraps every return point below; `capturedVerdict` — a verdict this function
  // actually REACHED, never synthesized — wins over whatever `withPage` itself resolves to.
  let capturedVerdict = null;
  // plan 5202: length of a leftover composer draft cleared before typing, stamped on EVERY verdict.
  let clearedDraftChars = 0;
  const capture = (v) => {
    capturedVerdict = { ...v, clearedDraftChars };
    return capturedVerdict;
  };
  const outcome = await withPage(
    wsUrl,
    async (page) => {
      await page.send('Page.enable');
      if (url) {
        await page.send('Page.navigate', { url });
        // Poll for the composer rather than racing a load event — the SPA renders it late.
        const ready = await pollFor(() => evaluate(page, `!!${COMPOSER_QUERY}`), {
          timeoutMs: composerWaitMs,
          intervalMs: 500,
        });
        if (!ready) return capture(FAIL('composer-not-found'));
      }
      const focused = await evaluate(
        page,
        `(()=>{const n=${COMPOSER_QUERY};if(!n)return false;n.focus();return document.activeElement===n||n.contains(document.activeElement);})()`,
      );
      if (!focused) return capture(FAIL('composer-not-focusable'));
      // plan 5202: claude.ai KEEPS a draft whose send never went through (observed 2026-10-25: the
      // environment was still connecting, Enter did nothing), and `Input.insertText` APPENDS to it —
      // the next call typed the message twice. So never insert onto an unknown composer: read it,
      // reuse a byte-identical leftover, otherwise clear it first.
      const readDraft = () =>
        evaluate(
          page,
          `(()=>{const n=${COMPOSER_QUERY};return n?{found:true,text:n.innerText}:{found:false};})() /*composer-draft*/`,
        );
      // Select-all + delete inside the composer; execCommand keeps ProseMirror's own state in step.
      const clearComposer = async () => {
        await evaluate(
          page,
          `(()=>{const n=${COMPOSER_QUERY};if(!n)return false;n.focus();document.execCommand('selectAll',false);document.execCommand('delete',false);return true;})() /*composer-clear*/`,
        );
        const r = await readDraft();
        return r?.found ? r.text : null;
      };
      // A null read is a FAILED read, not an empty composer: typing onto an unread draft is the
      // double-message bug. Retry briefly, then give up without typing. `{found:false}` is a
      // different answer (the page read fine and there is no composer): that is composer-not-found,
      // but only if it is still the answer when the retry budget runs out (a re-render can drop the
      // editor for one read).
      let composerAbsent = false;
      const draftRead = await pollFor(
        async () => {
          const r = await readDraft();
          composerAbsent = r?.found === false;
          return r?.found === true && typeof r.text === 'string' ? { d: r.text } : false;
        },
        {
          timeoutMs: preEnterStateRetryBudgetMs,
          intervalMs: PRE_ENTER_STATE_RETRY_INTERVAL_MS,
        },
      );
      if (!draftRead && composerAbsent) return capture(FAIL('composer-not-found'));
      if (!draftRead) return capture(FAIL('draft-unreadable'));
      const leftover = draftRead.d;
      let reusedDraft = false;
      if (leftover.trim()) {
        if (normalizeComposerText(leftover) === normalizeComposerText(text)) {
          reusedDraft = true;
        } else {
          const after = await clearComposer();
          if (after === null || after.trim()) {
            return capture({ ok: false, stage: 'draft-not-cleared', typed: after });
          }
          clearedDraftChars = leftover.length;
        }
      }
      if (!reusedDraft) await page.send('Input.insertText', { text });
      const typed = await evaluate(
        page,
        // innerText, NOT textContent: textContent joins ProseMirror's blocks with nothing at all,
        // so multi-line text reads back as "line oneline two" and can never match. Measured on the
        // real composer 2026-08-25 — see normalizeComposerText's header for the raw read-backs.
        `(()=>{const n=${COMPOSER_QUERY};return n?n.innerText:null;})()`,
      );
      // Verify the text actually landed BEFORE submitting — an empty composer would send nothing
      // and the caller would still believe the session was woken. Compares the FULL text, EXACTLY
      // (after normalizing the reshaping ProseMirror's contenteditable is free to introduce — see
      // normalizeComposerText's header for what is tolerated and why), not a substring: an earlier
      // prefix check, and then a substring (`includes`) check, both let an unrelated pre-existing
      // composer body (leftover from a prior failed attempt, or the intended text embedded inside
      // a longer stale draft) satisfy the precheck even though the actual insert never landed.
      if (!typed || normalizeComposerText(typed) !== normalizeComposerText(text)) {
        return capture({ ok: false, stage: 'text-not-inserted', typed });
      }
      if (!submit) return capture({ ok: true, stage: 'typed-not-submitted', typed });
      const readSendState = () =>
        evaluate(
          page,
          `(()=>{const n=${COMPOSER_QUERY};let turnCount=0,turnCountAvailable=false;try{if(typeof document.querySelectorAll!=='function')throw new Error('querySelectorAll unavailable');const turns=document.querySelectorAll('[data-testid="user-message"]');const count=turns?.length;if(Number.isSafeInteger(count)&&count>=0){turnCount=count;turnCountAvailable=true;}}catch{}return {composerText:n?n.textContent:null,turnCount,turnCountAvailable};})()`,
        );
      // `turnCountAvailable` only says the QUERY ran — a valid selector never throws, so it is
      // true even when the selector matches nothing. What decides whether the counter can be
      // TRUSTED is whether it ever matched a turn: a session being woken always has at least one
      // prior user message, so a selector matching zero nodes both before AND after the settle
      // window is broken (renamed/virtualized DOM), not an empty conversation. Treating that as
      // "no turn started" would report every successful wake as failed and invite a duplicate
      // resend, so an UNINFORMATIVE counter hands the verdict to the composer instead.
      // `[data-testid="user-message"]` live-verified against production claude.ai 2026-08-25
      // (plan 3415 review): the selector matched, and the count went 0 -> 1 across a real send.

      // F4 (plan 3451): a single transient pre-Enter read failure must not permanently poison the
      // turn counter for the WHOLE attempt. `turnCounterAvailable()` below requires BOTH
      // `initialState` and every post-Enter `state` to have `turnCountAvailable === true` — with
      // `initialState` read only ONCE (the pre-fix behavior), one dropped CDP round trip here made
      // the counter uninformative for good, which (combined with the event-log tier also being
      // unavailable) meant a cleared composer reported `sent` even when delivery genuinely failed —
      // exactly the plan-3415 uninformative-counter trade firing on data that was never actually
      // uninformative, only unread. `readSendState()` returns `null` ONLY on a genuine CDP/protocol
      // failure (`evaluate()`'s never-throws contract) — a query that RAN but matched nothing is a
      // truthy object (`turnCountAvailable: false`), so this retry never masks a real "selector
      // unavailable" state, only an outright dropped read. Bounded and cheap
      // (`PRE_ENTER_STATE_RETRY_BUDGET_MS`, folded into `composerOuterTimeoutMs`'s derivation above
      // since it adds measurable wall time on top of the existing poll budgets) — a handful of
      // quick attempts, not a full poll window.
      // plan 5202: a waking environment leaves the send control non-interactive; pressing Enter then
      // does nothing and strands the draft. Wait (bounded) for it to enable. Structural signals only
      // (`disabled` / `aria-disabled`) — no locale text. No button found = unknown, so do not block
      // (the pre-existing behaviour); a found-disabled button, or a read that FAILED (null, a transient
      // CDP failure) on the last poll, counts as not confirmed: keep polling, never press Enter blind.
      // Selectors from the 2026-10-25 live read of claude.ai (Swedish locale): the idle send button
      // carries aria-keyshortcuts="Enter" (a11y snapshot `button "Skicka"`); while a session runs it is
      // replaced by `button[data-testid="code-prompt-stop"]`. `code-prompt-send` is INFERRED by analogy
      // with code-prompt-input / code-prompt-stop, not verified. The design system marks disabled via
      // `disabled`, `aria-disabled="true"` or a `data-disabled` attribute.
      let sendControlDisabled = false;
      await pollFor(
        async () => {
          const s = await evaluate(
            page,
            `(()=>{${SEND_CONTROL_JS}const n=${COMPOSER_QUERY};const b=findSendControl(n,document);if(!b)return {found:false,enabled:true};return {found:true,enabled:sendControlEnabled(b)};})() /*send-control*/`,
          );
          // null = the read itself failed: NOT proof the control is enabled.
          sendControlDisabled = !s || s.enabled === false;
          return !sendControlDisabled;
        },
        { timeoutMs: sendEnabledWaitMs, intervalMs: sendEnabledPollIntervalMs },
      );
      if (sendControlDisabled) {
        // Never leave a half-sent draft behind for the next call to trip over.
        const leftAfterClear = await clearComposer();
        return capture({
          ok: false,
          stage: 'environment-still-connecting',
          typed,
          composerCleared: leftAfterClear !== null && !leftAfterClear.trim(),
        });
      }
      const initialState = await pollFor(readSendState, {
        timeoutMs: preEnterStateRetryBudgetMs,
        intervalMs: PRE_ENTER_STATE_RETRY_INTERVAL_MS,
      });
      // --- Event-log confirmation tier setup (plan 3451): capture the BEFORE rows now, alongside
      // `initialState`, before Enter is dispatched — a clean pre-send baseline for the confirmation
      // poll further down, right where this tier's full WHY and its closed verdict table live.
      // `url` was just navigated to above when present, so validate it directly; otherwise this
      // call never navigated (an existing tab), so read the page's own CURRENT location instead of
      // guessing.
      const sessionId = url
        ? sessionIdFromUrl(url)
        : sessionIdFromUrl(await evaluate(page, 'location.href'));
      // F5 (review round 2): the confirmation path — this baseline read AND every poll attempt
      // below — rides the LEAN projection (`fetchLeanUserEvents`), not the full-row
      // `fetchSessionEvents` every OTHER consumer of this module needs. See that function's own doc
      // comment for why the confirmation path specifically benefits from the lighter shape.
      const beforeRows = sessionId
        ? // CONFIRM_EVENTS_LIMIT, not EVENTS_LIMIT_DEFAULT: the baseline and the confirmation poll
          // below MUST read the same window, or freshness is judged against a different population
          // than the one it is comparing (a row absent from a narrow baseline but present in a wide
          // poll read would look new when it is not, and vice versa).
          await fetchLeanUserEvents(page, sessionId, CONFIRM_EVENTS_LIMIT)
        : null;
      // Normalized ONCE (round 3) and threaded through both `eventBaseline` (which needs it for
      // the text-novelty fallback, F1) and `confirmingUserEvent` below (which needs it as the
      // substring needle) — never re-normalized per row, and never a second normalizer.
      const wantedText = normalizeComposerText(text);
      const baseline = eventBaseline(beforeRows, wantedText);
      for (const type of ['keyDown', 'keyUp']) {
        await page.send('Input.dispatchKeyEvent', {
          type,
          key: 'Enter',
          code: 'Enter',
          windowsVirtualKeyCode: 13,
          nativeVirtualKeyCode: 13,
          text: type === 'keyDown' ? '\r' : undefined,
        });
      }
      // `state` holds the latest CONFIRMED post-Enter read, never the pre-Enter snapshot. It
      // starts `null` (not `initialState`) on purpose: `initialState.composerText` is guaranteed
      // non-empty (the text-inserted precheck just proved it), so if every post-Enter read failed
      // and this instead fell back to `initialState`, `composerStillPopulated()` would read as
      // true from data that predates the send attempt entirely — silently reusing a stale snapshot
      // as if it were fresh, which could fire the submit-button fallback (or worse, hide a turn
      // that actually did start) over an already-delivered message.
      let state = null;
      let havePostEnterRead = false;
      const composerStillPopulated = () => Boolean(state?.composerText?.trim());
      const turnCounterAvailable = () =>
        havePostEnterRead &&
        initialState?.turnCountAvailable === true &&
        state?.turnCountAvailable === true;
      // Informative = the selector matched at least one turn at some point in this attempt.
      const turnCounterInformative = () =>
        turnCounterAvailable() && (initialState.turnCount > 0 || state.turnCount > 0);
      const turnStarted = () =>
        turnCounterInformative() && state.turnCount > initialState.turnCount;

      // A turn increase is the only early conclusive signal. Composer-cleared with no turn is
      // ambiguous while the SPA may still be materialising the turn, so it never ends a poll.
      // `onFreshRead` lets a caller learn whether THIS invocation ever got a confirmed read, as
      // opposed to `havePostEnterRead`, which stays true forever once any read anywhere succeeds.
      const waitForTurnIncrease = (onFreshRead) =>
        pollFor(
          async () => {
            const next = await readSendState();
            if (next) {
              state = next;
              havePostEnterRead = true;
              onFreshRead?.();
            }
            return turnStarted();
          },
          { timeoutMs: submitWaitMs, intervalMs: submitPollIntervalMs },
        );
      await waitForTurnIncrease();

      // --- Event-log confirmation tier (plan 3451), built on `sessionId`/`beforeRows`/`baseline`
      // captured above, right before Enter was dispatched. --------------------------------------
      //
      // WHY THIS TIER EXISTS (measured live 2026-08-25). Five wake messages were sent through this
      // function; it reported an ok, "submitted"-shaped verdict for all five — but the sessions'
      // OWN event logs showed only THREE actually arrived. Both DOM signals above (the turn
      // counter AND the composer-cleared read) were wrong TOGETHER on the same attempts. Proof of
      // mechanism: the successful re-send on one of the missed sessions contained the intended
      // text TWICE, concatenated — the first send typed into the composer, Enter did not submit,
      // the composer was never cleared, and the SECOND send's `Input.insertText` appended to that
      // leftover body instead of replacing it. The real worst case here is not a duplicate message
      // (a human notices and shrugs) — it is a session that was NOT woken being reported woken, so
      // nobody ever re-sends and it stays dead. A third, independent signal was needed, one that
      // can catch both DOM reads being wrong at once.
      //
      // WHY THE EVENT LOG over `Network.responseReceived`: it is the repo-standard call this
      // module and wake-stalls.mjs already make for session state (`fetchSessionEvents`/
      // `API_HEADERS_EXPR`), so it needs no new CDP domain subscription and no new failure surface
      // to reason about; and it confirms delivery in BOTH directions — a genuinely NEW `user`
      // event, whose OWN TEXT contains what was sent, proves the message reached the session's own
      // transcript, not merely that a submit POST fired (which is all `Network.responseReceived`
      // could ever tell you, and a fired POST is not proof the server accepted or processed it).
      //
      // WHY A NEW EVENT ALONE IS NOT ENOUGH (plan 3451 F1, a REGRESSION found in this tier's own
      // FIRST cut): that first version confirmed on ANY new `user` event, keyed only on a
      // marker/count change. A human, or a concurrent automation, sending anything ELSE into the
      // same session during the confirm window then made a FAILED wake report
      // `sent-confirmed-by-event-log` — the caller never retries and the session stays dead. That
      // is the very false-positive class this whole tier exists to remove, reintroduced on the new
      // signal itself. `confirmingUserEvent` below requires the SENT text to be found INSIDE the
      // new row's own content, not merely that some new row exists — see its own doc comment above
      // for the exact two-part test.
      //
      // WHY THIS RUNS BEFORE THE FALLBACK-CLICK DECISION (plan 3451 F2, the OTHER regression this
      // round fixes): this tier used to run AFTER the click block below. If Enter had actually
      // delivered while both DOM signals lied, the click fired anyway (no signal existed yet to
      // stop it) and submitted a SECOND copy of the message — the exact duplicate-message outcome
      // this module exists to prevent, caused by the very tier meant to prevent it. Consulting the
      // event log HERE, before the click block can run, means a confirmed verdict returns
      // immediately and the click is never reached.
      let eventLogVerdict = 'unavailable'; // 'confirmed' | 'absent' | 'unavailable'
      let confirmedRow = null;
      if (sessionId && Array.isArray(beforeRows)) {
        // `latestReadOk` — not the poll's own return value — is what decides UNAVAILABLE vs ABSENT
        // below: a poll where EVERY attempt fails to read (network hiccup, closed tab) must resolve
        // UNAVAILABLE, not ABSENT, or a flaky read would silently demote an actual successful send
        // to a reported failure — exactly the false-failure risk this whole tier exists to remove
        // from the OTHER two signals must not be reintroduced here on a THIRD.
        //
        // F4 (review round 2, a REGRESSION found in this tier's own first cut): `latestReadOk` must
        // reflect the MOST RECENT attempt, never "any attempt ever succeeded". The pre-fix version
        // only ever set this `true` and never back to `false` on a later failure — so read 1
        // succeeding (seeing nothing new yet), the message THEN actually delivering, and every
        // later poll attempt failing (a network hiccup, a closed tab) still reported ABSENT off
        // that one stale early success, and a caller retrying on ABSENT would resend an
        // already-delivered message. Reassigning `latestReadOk` on every attempt (not just once)
        // means a trailing run of failures correctly demotes the verdict to UNAVAILABLE instead.
        let latestReadOk = false;
        await pollFor(
          async () => {
            const rows = await fetchLeanUserEvents(page, sessionId, CONFIRM_EVENTS_LIMIT);
            latestReadOk = Array.isArray(rows);
            if (!latestReadOk) return false;
            const hit = confirmingUserEvent(rows, wantedText, baseline);
            if (hit) {
              confirmedRow = hit;
              return true;
            }
            return false;
          },
          { timeoutMs: eventConfirmWaitMs, intervalMs: CONFIRM_POLL_INTERVAL_MS },
        );
        eventLogVerdict = !latestReadOk ? 'unavailable' : confirmedRow ? 'confirmed' : 'absent';
      }
      if (eventLogVerdict === 'confirmed') {
        return capture({
          ok: true,
          stage: 'sent-confirmed-by-event-log',
          typed,
          eventLog: 'confirmed',
        });
      }

      // Only text that is STILL present after the full Enter settle window proves Enter did not
      // send, making one fallback click safe. A cleared composer is ambiguous and is never retried.
      // `composerStillPopulated()` is false while `state` is still null (no confirmed read yet),
      // so a run of read failures here correctly skips the click rather than acting on stale text.
      if (!turnStarted() && composerStillPopulated()) {
        const clicked = await evaluate(
          page,
          `(()=>{${SEND_CONTROL_JS}const n=${COMPOSER_QUERY};const button=findSendControl(n,document);if(!button||!sendControlEnabled(button))return false;button.click();return true;})()`,
        );
        // `evaluate()` never throws — it returns null for a genuine CDP/protocol failure, which is
        // NOT the same thing as the expression legitimately returning `false` (no button found, or
        // the button was disabled — nothing happened). A null here could also mean the click's own
        // side effect (the composer submitting, a re-render) invalidated the execution context
        // before `return true` could be serialized back — i.e. the click may have already fired.
        // Falling through to the checks below on a null would read the PRE-click snapshot and
        // (falsely) report `still-in-composer`, the ONE stage a caller treats as safe to retry,
        // over a click whose outcome is genuinely unknown. `false` alone is safe to fall through.
        if (clicked === null) {
          return capture({ ok: false, stage: 'click-attempt-unreadable', typed });
        }
        if (clicked) {
          // A click was just dispatched — it may have already submitted the message. From here on,
          // `state` must be a FRESH post-click read, never the pre-click snapshot that put us in
          // this branch: `waitForTurnIncrease` only overwrites `state` when a poll attempt actually
          // returns something, so a run of read failures after the click would otherwise silently
          // leave `state` holding the composer-populated / no-turn-increase snapshot from BEFORE
          // the click — reporting `still-in-composer`, the ONLY stage a caller treats as safe to
          // retry, over a click that may have already sent the message. That duplicate send is
          // exactly what this module exists to prevent, so an unconfirmed post-click read gets its
          // own honest, unretryable stage instead of silently reusing stale state.
          let havePostClickRead = false;
          await waitForTurnIncrease(() => {
            havePostClickRead = true;
          });
          if (!havePostClickRead) {
            return capture({ ok: false, stage: 'post-click-unreadable', typed });
          }
        }
      }
      // Every post-Enter read failed — we truly don't know what happened after Enter. Falling
      // through to the checks below would treat that as "cleared, counter uninformative" (state is
      // null) and confidently report `sent`, which is exactly the false-positive this null
      // initialization exists to prevent. Report it as its own honest, unconfirmed stage instead.
      if (!havePostEnterRead) return capture({ ok: false, stage: 'post-enter-unreadable', typed });

      // Closed verdict table (THREE-TIER, plan 3451 — the event log's `confirmed` branch already
      // returned above, BEFORE the click block could ever run; only its two non-confirming
      // outcomes fall through to here):
      //   event log readable, NO confirming user event, composer still populated -> still-in-composer
      //     (DOM agrees; the one stage a caller treats as safe to retry)
      //   event log readable, NO confirming user event, composer NOT populated -> submit-unconfirmed-no-new-user-event
      //     (outranks a DOM `turnStarted()` "sent" too — a readable event log that saw nothing beats
      //     a turn counter that could be reading a renamed/virtualized selector)
      //   event log UNAVAILABLE (no derivable session id, or every event-log read failed) -> falls
      //     through to the ORIGINAL two-signal DOM table below, UNCHANGED, except its two OK stages
      //     are suffixed `-event-log-unavailable` so a caller can never mistake a DOM-only guess
      //     for one the event log actually confirmed. Non-ok DOM stages keep their exact original
      //     names — `still-in-composer` in particular must stay byte-identical, it is the one stage
      //     every caller already treats as safe to retry.
      if (eventLogVerdict === 'absent') {
        if (composerStillPopulated()) {
          return capture({ ok: false, stage: 'still-in-composer', typed, eventLog: 'absent' });
        }
        return capture({
          ok: false,
          stage: 'submit-unconfirmed-no-new-user-event',
          typed,
          eventLog: 'absent',
        });
      }
      // eventLogVerdict === 'unavailable' from here down: the ORIGINAL DOM-only table (pre-3451),
      // untouched in its ordering and its non-ok stage names — only the two OK stages gain the
      // `-event-log-unavailable` suffix documented above.
      //   turn increase observed                      -> sent-event-log-unavailable (strongest DOM proof)
      //   composer still populated                    -> still-in-composer (safe to retry)
      //   composer cleared, counter UNINFORMATIVE     -> sent-composer-cleared-turn-counter-uninformative-event-log-unavailable
      //   composer cleared, counter informative, flat -> cleared-no-turn (genuinely ambiguous)
      if (turnStarted()) {
        return capture({
          ok: true,
          stage: 'sent-event-log-unavailable',
          typed,
          eventLog: 'unavailable',
        });
      }
      if (composerStillPopulated()) {
        return capture({ ok: false, stage: 'still-in-composer', typed, eventLog: 'unavailable' });
      }
      if (!turnCounterInformative()) {
        // DELIBERATE TRADE (ratified here, plan 3415): a composer that cleared while the turn
        // counter never matched a single turn — before OR after Enter — is reported `sent`, not
        // failed. Rejected alternative: report `cleared-no-turn` in this case too. Rejected
        // because a renamed or virtualized turn-list selector is a real, survivable failure mode
        // (a DOM refactor this script was never told about), and treating "selector found
        // nothing" as "no turn started" would turn EVERY successful wake into a reported failure
        // the moment that happens — inviting a caller to resend a message that already landed. A
        // false `sent` (occasionally missing a genuinely stuck send) is judged the lesser risk
        // than a false failure that reliably causes a duplicate resend, so an uninformative
        // counter defers entirely to the composer.
        // CAVEAT (plan 3451): this trade governs ONLY when the event log itself is UNAVAILABLE —
        // whenever a session id is derivable and the event log reads cleanly, its verdict above
        // (confirmed / absent) decides the outcome instead, regardless of what this counter says.
        return capture({
          ok: true,
          stage: 'sent-composer-cleared-turn-counter-uninformative-event-log-unavailable',
          typed,
          eventLog: 'unavailable',
        });
      }
      return capture({ ok: false, stage: 'cleared-no-turn', typed, eventLog: 'unavailable' });
    },
    { timeoutMs: outerMs, fallback: FAIL('page-unreachable') },
  );
  // F3 (plan 3451): the send's own verdict wins over a transport-supplied fallback; see the
  // `capture()` note above.
  return capturedVerdict ?? outcome;
}
