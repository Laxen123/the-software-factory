// scripts/hooks/lib/subject-index.mjs — the one wiki subject index (plan 6111, task 2.2).
//
// WHAT IT IS. Every wiki subject page (and every inline banner a project adapter makes) reaches a
// session through this module: it decides WHICH subjects a hook event names, WHICH of those are
// already in this context, and WHAT text carries the rest. It replaces the per-source loaders'
// separate select-and-mark lifecycles (the loader factory and its callers, retired in plan 6111) with one pipeline:
//
//     normalizeHookPayload(payload)  -> ctx          one reader for every harness field
//     resolvePresence(ctx, deps)     -> presence     what this context already holds
//     select(ctx, presence, sources) -> selection    PURE: match, drop present, claims, caps
//     render(selection, opts)        -> rendered     the only page reader (prompt / path events)
//     renderStop(selection, opts)    -> rendered     the only page reader (Stop reopen)
//     commit(rendered, ctx, deps)    -> {won, lost}  the ONLY marker writer
//
// `evaluate` / `evaluateStop` run the whole pipeline for one event. The hook entries (prompt dispatcher,
// path loader, Stop loader, Codex adapter) call them (plan 6111 task 2.4).
//
// KIT-GENERIC. This file ships in the coord kit, so it names no project word. Anything a project
// owns (its own record vocabulary, its corporate-suffix folding, its distinctiveness rule, its
// generic alias deny tokens, its own banners) reaches it as an option or an adapter object.
//
// ── Sources ──────────────────────────────────────────────────────────────────────────────────
// A source is an object of the ADAPTER CONTRACT:
//
//   {
//     source:  string               name; metadata on every entry, the marker `hook` field, the tag
//     on?:     'text' | 'path'      which trigger it answers (default 'text'): text = the prompt
//                                   (UserPromptSubmit) and the reply (Stop); path = a file touch
//                                   (PostToolUse)
//     match(input) -> [entry]       input = the normalised ctx; entry = {
//                                     key,                 the source's own key (metadata)
//                                     pagePath?,           repo-relative page path, OR
//                                     inline?,             the banner text (no page file)
//                                     label?,              shown in headers, system messages, Stop
//                                     slug?,               page slug (what `claims` compares)
//                                   }
//     claims?: [slug]               page slugs this source owns: every OTHER source answering the
//                                   same trigger (`on`) drops those slugs. Static, not conditional
//                                   on a match (the former hard-coded dedicated-page set, generalised).
//     cap?:    number               at most this many fresh entries per event; the rest are counted
//                                   as `overflow` and stay unmarked, so a later event can show them
//     header?(shown, overflow, ctx) -> string           the section's leading text
//     systemMessage?(shown, overflow, ctx) -> string    the section's one-line user note
//   }
//
// A throwing `match` (or header / systemMessage) drops only its own source for that event.
// The module builds three page-dir sources itself, from page frontmatter, in the same shape:
//   aliasSource       `aliases:` phrases, left word boundary, open right edge, MIN_ALIAS_LEN, deny
//   triggerPathSource `triggerPaths:` repo-relative prefixes (on: 'path')
//   recordSource      page-basename id pass, then a whole-boundary distinctive alias pass, cap 15
// Page-dir sources scan frontmatter when they are BUILT (and keep only the frontmatter); the body
// is read by `render` / `renderStop`, only for entries that matched and are not present.
//
// ── Identity: the dedupe key ─────────────────────────────────────────────────────────────────
// Presence and markers are keyed by the PAGE IDENTITY, never by the source: the repo-relative page
// path for a page, `<source>#<key>` for an inline banner. So one page reached by a prompt alias, a
// file touch, a reply or an adapter is injected once per context, whichever source got there first
// (today the subject / path / dedicated loaders shared one marker root for the same reason). Inside
// one event the earlier source in the `sources` list wins a page two sources both match.
//
// ── Tag lines ────────────────────────────────────────────────────────────────────────────────
// Every prompt or path block carries one line `<!-- subject:<source>:<identity> <nonce> head|pointer -->`
// (the only change to the text today's loaders emit). nonce = tagNonce(contextId, identity), so a
// tag quoted from another context, a fixture or a plan body never counts as present here.
//
// ── Presence ─────────────────────────────────────────────────────────────────────────────────
// `presence(ctx, deps)` is the TRANSCRIPT SEAM. Without `deps.readTranscript` it returns
// { kind: 'unknown' }. With it, it calls
//     readTranscript({ ownTranscriptPath, contextId })
//       -> null / undefined / { kind: 'unknown' }      the transcript cannot be read or trusted
//       -> { texts: [string] }                          the text of every injection entry after the
//                                                       last compact boundary (prompt / tool hook
//                                                       context, developer messages)
// and parses the tag lines out of those texts itself, keeping only tags whose nonce matches THIS
// context: `head` tags are present, `pointer` tags are pointer-only (offered, never present). The
// reader owns the transcript format; the nonce check stays here so no reader can skip it.
// `resolvePresence` uses the transcript when known, else the marker store with today's
// per-context semantics. Either way the current turn's in-flight markers are added to `present`.
// Which reader: `deps.readTranscript` when the caller passes one (null = none); otherwise a
// Claude Code context gets the transcript reader of ./transcript-presence.mjs (over
// `deps.tmpdir`), and a Codex context gets none (marker store; plan 6111 task 2.0d).
// One cross-check guards a reader that silently stopped seeing carriers (a renamed entry type
// would read as "nothing injected", re-injecting every page on every event): when the reader
// reports ZERO carriers in its window while the marker store holds a hook-written head committed
// inside that window and older than CARRIER_WRITE_GRACE_MS, the transcript is not trusted and the
// marker store answers.
//
// ── Marker store ─────────────────────────────────────────────────────────────────────────────
// One root, `<tmpdir>/coord-subject-index` (a new name on purpose: a one-time re-inject per live
// session, the plan 4172 precedent), with three key kinds:
//   heads/<context>/<encoded identity>          {hook, bytes, at}; what `wiki-size-lint --report`
//                                               sums (summarizeMarkers reads this layout)
//   offered/<context>/<encoded identity>        an optional Stop pointer already offered once
//   inflight/<context>/<turn>/<encoded identity> created exclusively at commit, so parallel hooks of
//                                               one turn inject a page once even before either has
//                                               written anything else
// The context dirs are `safeMarkerKey(contextId)`, so `clearSessionMarkers(sessionId, roots)` (the
// compaction reset) clears this store exactly as it clears today's roots, agent siblings included.
//
// FAIL OPEN. No context id -> no dedupe: every event injects and nothing is written (today's rule).
// A failed marker write only means a later re-inject. A render error drops only that page.

import { readFileSync, readdirSync, mkdirSync, writeFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir as osTmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import {
  norm,
  phraseHit,
  parseInlineList,
  pageSlug,
  pageHead,
  capHead,
  sentBytes,
  splitFrontmatter,
  foldPointerLine,
  parseSessionId,
  parseAgentId,
  parseContextId,
  safeMarkerKey,
  markerDirFor,
  isRelayedAgentTurn,
  lastAssistantText,
  isHeadlessInvocation,
  wikiRunLabel,
} from './loader-common.mjs';
import {
  PAGE_SEND_CAP,
  PROMPT_SEND_BUDGET,
  STORE_ROOT_NAME,
  storeRootsAt,
  headReadLimit,
  encodeKey,
  decodeKey,
} from '../../coord/wiki-fold.mjs';
import { loadCoordConfig } from '../../coord/coord-config.mjs';
import { makeTranscriptReader } from './transcript-presence.mjs';

export { PAGE_SEND_CAP, PROMPT_SEND_BUDGET };

// ── Constants ────────────────────────────────────────────────────────────────────────────────

// A normalised alias must be at least this long to be eligible (subject-wiki-loader, plan 1254).
export const MIN_ALIAS_LEN = 4;
// Record source: at most this many fresh pages per event. SOURCE: none recorded. The number is
// carried unchanged from the two per-record loaders this module replaced (MAX_INJECT = 15 in
// both, introduced in commits b4530ab0a94 2026-06-27 and b92dad9c838 (plan 1074 Part 1));
// neither commit message, plan nor runbook gives a measurement or an operator instruction for it.
// Overflow is disclosed and loads on a later prompt.
export const RECORD_CAP = 15;
// A reply naming this many page-backed subjects gets optional pointers only (plan 4403 task 3).
export const ROSTER_GUARD = 6;
// An in-flight marker written WITHOUT a turn id (a payload with neither prompt_id nor turn_id)
// counts for this long. Source: plan 6111 task 2.0b (2026-11-13): five parallel Reads of one turn
// ran their PostToolUse hooks within 1.2 s (16.669-17.84 s); 60 s leaves a wide margin while a
// later turn of the same context, which cannot start sooner, still re-checks presence.
export const NO_TURN_INFLIGHT_TTL_MS = 60_000;
// How long after a hook commits a head its transcript carrier may still be missing. Source: plan
// 6111 tasks 2.0b and 2.0c (2026-11-13): the harness wrote the hook_additional_context attachment
// within 2 ms of the hook's exit, in the same millisecond as the tool result, on the main thread
// and in a sub-agent. 10 s is a wide margin that still catches a reader gone blind by the next turn.
export const CARRIER_WRITE_GRACE_MS = 10_000;
export { STORE_ROOT_NAME };

const NO_TURN = 'no-turn';
const TAG_RX = /<!-- subject:([^:\s]+):(\S+) ([0-9a-f]{10}) (head|pointer) -->/g;

// ── Payload normaliser ───────────────────────────────────────────────────────────────────────

// One reader for every hook payload field the index uses, for both harnesses. `deps.readReply`
// (default lastAssistantText) reads the Stop reply from a transcript when the payload carries no
// `last_assistant_message`; `deps.harness` forces the harness (the Codex adapter knows which it is).
// `deps.env` (default the process environment) carries the run label (WIKI_RUN, plan 6591).
export function normalizeHookPayload(payload, deps = {}) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const event = String(p.hook_event_name ?? p.hookEventName ?? deps.event ?? '');
  const harness =
    deps.harness ?? (p.turn_id !== undefined || p.turnId !== undefined ? 'codex' : 'claude');
  const sessionId = parseSessionId(p);
  const agentId = parseAgentId(p);
  const contextId = parseContextId(p);
  const env = deps.env ?? process.env;
  // Who the run was: the label the launcher set, else derived (plan 6591 Design point 2).
  const run =
    wikiRunLabel(env) ||
    `${harness}:${agentId ? 'sub-agent' : isHeadlessInvocation(env) ? 'headless' : 'session'}`;
  const turnId = String(
    (harness === 'codex' ? (p.turn_id ?? p.turnId) : (p.prompt_id ?? p.promptId)) ?? '',
  );
  const transcriptPath = p.transcript_path || p.transcriptPath || null;
  const agentTranscriptPath = p.agent_transcript_path || p.agentTranscriptPath || null;

  // The transcript of THIS context (what a presence reader reads). A Claude sub-agent's payload
  // carries the PARENT's transcript_path; its own file sits beside it (layout measured 2026-11-13,
  // plan 6111 task 2.0b). SubagentStop names it outright.
  let ownTranscriptPath = transcriptPath;
  if (agentTranscriptPath) ownTranscriptPath = agentTranscriptPath;
  else if (agentId) {
    ownTranscriptPath =
      harness === 'claude' && transcriptPath && sessionId
        ? join(dirname(transcriptPath), sessionId, 'subagents', `agent-${agentId}.jsonl`)
        : null;
  }

  const isStop = event === 'Stop' || event === 'SubagentStop';
  let text = '';
  let relayedAgentTurn = false;
  if (isStop) {
    // Today's Stop path choice (guard 23): a sub-agent reads only its OWN transcript and fails
    // closed (reads nothing) without one, never the parent's last message.
    const replyPath = agentId ? agentTranscriptPath || '' : transcriptPath || '';
    const readReply = deps.readReply ?? lastAssistantText;
    text = String(p.last_assistant_message || '');
    if (!text) {
      try {
        text = String(readReply(replyPath) || '');
      } catch {
        text = '';
      }
    }
  } else if (event === 'UserPromptSubmit' || p.prompt !== undefined) {
    text = String(p.prompt ?? p.user_prompt ?? '');
    relayedAgentTurn = isRelayedAgentTurn(text);
  }

  const filePath = p.tool_input?.file_path;
  const touchedPaths = filePath ? [String(filePath)] : [];

  return {
    event,
    harness,
    contextId,
    sessionId,
    agentId,
    run,
    turnId,
    text,
    relayedAgentTurn,
    touchedPaths,
    transcriptPath,
    ownTranscriptPath,
    // Guard 22: a Stop reopen that cannot dedupe would reopen forever, so no context id -> none.
    // One reopen per turn (plan 8632): the harness marks every stop that follows a reopen, and the
    // repeated reply names every subject again.
    reopenAllowed: Boolean(contextId) && !(p.stop_hook_active ?? p.stopHookActive),
  };
}

// ── Identity, tags, encoding ─────────────────────────────────────────────────────────────────

export function entryIdentity(source, entry) {
  if (entry.pagePath) return String(entry.pagePath).replace(/\\/g, '/');
  return `${source}#${entry.key}`;
}

export function tagNonce(contextId, identity) {
  return createHash('sha256')
    .update(`${contextId ?? ''}\0${identity}`)
    .digest('hex')
    .slice(0, 10);
}

export function tagLine(source, identity, contextId, kind) {
  return `<!-- subject:${source}:${identity} ${tagNonce(contextId, identity)} ${kind} -->`;
}

// Every tag in `text` as { source, identity, nonce, kind }; the caller checks the nonce.
export function parseTagLines(text) {
  const out = [];
  for (const m of String(text ?? '').matchAll(TAG_RX)) {
    out.push({ source: m[1], identity: m[2], nonce: m[3], kind: m[4] });
  }
  return out;
}

// The key codec (identity <-> marker file name) lives with the store layout in wiki-fold.mjs.
export { encodeKey, decodeKey };

// ── Page-dir sources ─────────────────────────────────────────────────────────────────────────

const defaultRead = (p) => readFileSync(p, 'utf8');

// Scan `dirs` ([{ dir, rel }]) for *.md pages, keeping each page's FRONTMATTER only.
function scanFrontmatter(dirs, { readDir = readdirSync, readFile = defaultRead, filter } = {}) {
  const out = [];
  for (const { dir, rel } of dirs) {
    let files;
    try {
      files = readDir(dir)
        .map(String)
        .filter((f) => /\.md$/i.test(f) && (!filter || filter.test(f)));
    } catch {
      continue; // a missing dir contributes nothing (fail open)
    }
    for (const file of files) {
      let text;
      try {
        text = readFile(join(dir, file));
      } catch {
        continue;
      }
      out.push({
        slug: pageSlug(file),
        file: join(dir, file),
        rel: `${rel}/${file}`,
        frontmatter: splitFrontmatter(text).frontmatter,
      });
    }
  }
  return out;
}

// The selection entry for one scanned page. Page dirs come from the caller (today
// `subjectPageDirs(repoRoot)` in loader-common, and coord.config.json `wikiRecordDir`).
function pageEntry(page) {
  return {
    key: page.slug,
    slug: page.slug,
    label: page.slug,
    pagePath: page.rel,
    file: page.file,
    stripped: true, // render: frontmatter-stripped, trimEnd'd body (the subject loaders' shape)
  };
}

// The project's own alias deny words (coord.config.json `wikiAliasDeny`); [] when unreadable.
export function configuredAliasDeny(repoRoot) {
  try {
    return loadCoordConfig(repoRoot).wikiAliasDeny ?? [];
  } catch {
    return [];
  }
}

function subjectHeader(shown) {
  const labels = shown.map((s) => s.label).join(', ');
  const plural = shown.length > 1 ? 's' : '';
  return (
    `[subject-wiki loader] The prompt names ${shown.length} subject${plural} ` +
    `we keep a wiki page for: ${labels}. Injected once per session; treat as canonical subject ` +
    `knowledge and reconcile against it (+ the code) before answering. Write back to the page ` +
    `(and wiki/log.md) if you learn something durable.\n`
  );
}

// `aliases:` phrases -> page. `deny` is the WHOLE deny set (the caller passes its generic tokens
// plus configuredAliasDeny); an alias equal to a deny word, shorter than MIN_ALIAS_LEN after norm,
// or repeated is dropped; a page with no usable alias never matches.
export function aliasSource({
  source = 'subject-wiki',
  dirs,
  deny = [],
  minAliasLen = MIN_ALIAS_LEN,
  readDir,
  readFile,
  header = subjectHeader,
  systemMessage = (shown) =>
    `📄 subject-wiki: loaded ${shown.map((s) => s.label).join(', ')} (once per session)`,
} = {}) {
  const denySet = new Set(deny);
  const index = [];
  for (const page of scanFrontmatter(dirs, { readDir, readFile })) {
    const phrases = [];
    for (const alias of parseInlineList(page.frontmatter, 'aliases')) {
      const p = norm(alias);
      if (p.length < minAliasLen || denySet.has(p) || phrases.includes(p)) continue;
      phrases.push(p);
    }
    if (phrases.length) index.push({ page, phrases });
  }
  return {
    source,
    on: 'text',
    header,
    systemMessage,
    match(input) {
      const np = norm(input?.text ?? '');
      if (!np) return [];
      const out = [];
      const seen = new Set();
      for (const { page, phrases } of index) {
        if (seen.has(page.slug)) continue;
        if (phrases.some((p) => phraseHit(np, p))) {
          seen.add(page.slug);
          out.push(pageEntry(page));
        }
      }
      return out;
    },
  };
}

// Path separators that count as a boundary right after a triggerPaths prefix.
const SEP = new Set(['/', '.', '-', '_']);
const normPath = (p) =>
  String(p || '')
    .replace(/\\/g, '/')
    .toLowerCase();
function relMatchesTrigger(rel, T) {
  if (!rel.startsWith(T)) return false;
  return rel.length === T.length || SEP.has(rel[T.length]);
}

// Does the touched path hit any triggerPaths prefix? Ported unchanged from path-wiki-loader.mjs:
// a relative path, an absolute path under `repoRoot`, or an absolute path under another checkout
// (a boundary-delimited `/<prefix>` anywhere in it). Lowercase, forward-slash.
export function pathTriggerHit(filePathRaw, triggerPaths, repoRoot) {
  const P = normPath(filePathRaw);
  if (!P) return false;
  const rr = normPath(repoRoot).replace(/\/+$/, '');
  const candidates = [P.replace(/^\/+/, '')];
  if (rr && P.startsWith(rr + '/')) candidates.push(P.slice(rr.length + 1));
  for (const t of triggerPaths || []) {
    const T = normPath(t).replace(/^\/+/, '').replace(/\/+$/, '');
    if (!T) continue;
    for (const rel of candidates) if (relMatchesTrigger(rel, T)) return true;
    const needle = '/' + T; // test-proof: not-a-module-ref builds a wiki subject search needle, not a module path
    let idx = P.indexOf(needle);
    while (idx !== -1) {
      const after = idx + needle.length;
      if (after === P.length || SEP.has(P[after])) return true;
      idx = P.indexOf(needle, idx + 1);
    }
  }
  return false;
}

// `triggerPaths:` prefixes -> page, on a file touch.
export function triggerPathSource({
  source = 'path-wiki',
  dirs,
  repoRoot,
  readDir,
  readFile,
  header = (shown) =>
    `[path-wiki loader] You just touched a file under a wiki subject we keep a page for: ` +
    `${shown.map((s) => s.label).join(', ')}. ` +
    `Injected once per context (triggered by the file path, not a mention). Treat as canonical subject ` +
    `knowledge and reconcile against it (+ the code) before answering. Write back to the page (and ` +
    `wiki/log.md) if you learn something durable.\n`,
  systemMessage = (shown) =>
    `📁 path-wiki: loaded ${shown.map((s) => s.label).join(', ')} (once per context)`,
} = {}) {
  const index = [];
  for (const page of scanFrontmatter(dirs, { readDir, readFile })) {
    const triggerPaths = parseInlineList(page.frontmatter, 'triggerPaths').filter(
      (s) => s && s.trim(),
    );
    if (triggerPaths.length) index.push({ page, triggerPaths });
  }
  return {
    source,
    on: 'path',
    header,
    systemMessage,
    match(input) {
      const out = [];
      const seen = new Set();
      for (const filePath of input?.touchedPaths ?? []) {
        for (const { page, triggerPaths } of index) {
          if (seen.has(page.slug)) continue;
          if (pathTriggerHit(filePath, triggerPaths, repoRoot)) {
            seen.add(page.slug);
            out.push(pageEntry(page));
          }
        }
      }
      return out;
    },
  };
}

// Whole-phrase hit with BOTH word boundaries (a full proper name must not hit inside a longer
// one). Both args already norm()'d. Same rule as the project's record matcher.
export function phraseHitWhole(haystack, phrase) {
  let from = 0;
  for (;;) {
    const i = haystack.indexOf(phrase, from);
    if (i < 0) return false;
    const leftOk = i === 0 || haystack[i - 1] === ' ';
    const end = i + phrase.length;
    const rightOk = end === haystack.length || haystack[end] === ' ';
    if (leftOk && rightOk) return true;
    from = i + 1;
  }
}

const escapeRx = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// One page per record: an id pass (a page basename named literally in the text, whole word,
// case-insensitive, in order of first mention), then an alias pass (each `aliases:` phrase,
// `foldName(norm(alias))`, kept only when `isDistinctive(phrase)`, matched with both word
// boundaries against norm(text)). Id pass wins; de-duplicated by page; `cap` fresh pages per event.
// `fileFilter` limits which basenames are records; `foldName` / `isDistinctive` / `header` /
// `systemMessage` are the project's (its corporate-suffix folding, its distinctiveness rule).
export function recordSource({
  source,
  dir,
  rel,
  fileFilter,
  foldName = (n) => n,
  isDistinctive = (phrase) => phrase.length >= MIN_ALIAS_LEN,
  cap = RECORD_CAP,
  readDir,
  readFile,
  header = (shown, overflow) =>
    `[${source}] The prompt names ${shown.length + Math.max(0, overflow)} record page(s).` +
    (overflow > 0 ? ` (${overflow} more matched but were capped.)` : '') +
    '\n',
  systemMessage = (shown, overflow) =>
    `${source}: loaded ${shown.map((s) => s.label).join(', ')}` +
    `${overflow > 0 ? ` (+${overflow} more)` : ''} (once per session)`,
} = {}) {
  const pages = scanFrontmatter([{ dir, rel }], { readDir, readFile, filter: fileFilter });
  const byId = new Map(pages.map((page) => [page.slug, page]));
  const idRx = pages.length
    ? new RegExp(`\\b(?:${pages.map((p) => escapeRx(p.slug)).join('|')})\\b`, 'gi')
    : null;
  const names = [];
  for (const page of pages) {
    for (const alias of parseInlineList(page.frontmatter, 'aliases')) {
      const phrase = foldName(norm(alias));
      if (isDistinctive(phrase)) names.push({ phrase, id: page.slug });
    }
  }
  return {
    source,
    on: 'text',
    cap,
    header,
    systemMessage,
    match(input) {
      const text = String(input?.text ?? '');
      const matched = new Map();
      if (idRx) {
        for (const m of text.matchAll(idRx)) {
          const id = m[0].toLowerCase();
          if (byId.has(id) && !matched.has(id))
            matched.set(id, { ...pageEntry(byId.get(id)), via: 'id' });
        }
      }
      const np = norm(text);
      if (np) {
        for (const { phrase, id } of names) {
          if (matched.has(id)) continue;
          if (phraseHitWhole(np, phrase))
            matched.set(id, { ...pageEntry(byId.get(id)), via: 'name' });
        }
      }
      return [...matched.values()];
    },
  };
}

// ── Marker store ─────────────────────────────────────────────────────────────────────────────

// The store's roots under `tmp`. The layout is owned by scripts/coord/wiki-fold.mjs so the size
// lint's --report and the compaction reset read the same names.
export function storeRoots(tmp = osTmpdir()) {
  return storeRootsAt(tmp);
}

function listKeys(dir) {
  try {
    return readdirSync(dir).map(decodeKey);
  } catch {
    return [];
  }
}

const turnBucket = (turnId) => (turnId ? safeMarkerKey(turnId) : NO_TURN);

// In-flight identities of THIS turn (a no-turn marker counts only while it is fresh).
function inflightKeys(ctx, roots, now) {
  const dir = join(markerDirFor(roots.inflight, ctx.contextId), turnBucket(ctx.turnId));
  if (ctx.turnId) return listKeys(dir);
  const out = [];
  try {
    for (const name of readdirSync(dir)) {
      try {
        if (now - statSync(join(dir, name)).mtimeMs < NO_TURN_INFLIGHT_TTL_MS)
          out.push(decodeKey(name));
      } catch {
        /* vanished */
      }
    }
  } catch {
    /* none */
  }
  return out;
}

// The marker store as a presence source: today's per-context semantics.
export function markerPresence(ctx, { tmpdir: tmp, now = Date.now } = {}) {
  if (!ctx?.contextId) {
    return { kind: 'none', present: new Set(), offered: new Set(), stopPresent: new Set() };
  }
  const roots = storeRoots(tmp);
  const headsDir = markerDirFor(roots.heads, ctx.contextId);
  const records = headsRecords(headsDir);
  return {
    kind: 'markers',
    present: new Set([...records.map((r) => r.id), ...inflightKeys(ctx, roots, now())]),
    offered: new Set(listKeys(markerDirFor(roots.offered, ctx.contextId))),
    // The identities a Stop reopen demanded: their heads marker carries `stop: true` (see commit).
    // A Stop reason carries no tag lines (session decision 6), so these records are the only trace
    // of such a page; presence joins them with the transcript.
    stopPresent: new Set(records.filter((r) => r.stop).map((r) => r.id)),
    // When each hook-written (non-Stop) head was committed, epoch ms (NaN when the marker carries
    // no readable `at`): resolvePresence's cross-check of a transcript that shows no carriers.
    hookHeadTimes: records.filter((r) => !r.stop).map((r) => r.atMs),
  };
}

// Every heads marker of one context dir as { id, stop, atMs }. A legacy or torn marker still
// names a present page; it is just not a Stop record and has no time.
function headsRecords(dir) {
  const out = [];
  let names = [];
  try {
    names = readdirSync(dir);
  } catch {
    return out; // none
  }
  for (const name of names) {
    let meta = null;
    try {
      meta = JSON.parse(readFileSync(join(dir, name), 'utf8'));
    } catch {
      /* legacy `1` body or torn */
    }
    out.push({ id: decodeKey(name), stop: meta?.stop === true, atMs: Date.parse(meta?.at) });
  }
  return out;
}

// ── Presence (the transcript seam) ───────────────────────────────────────────────────────────

export function presence(ctx, { readTranscript } = {}) {
  if (typeof readTranscript !== 'function' || !ctx?.contextId) return { kind: 'unknown' };
  let got;
  try {
    got = readTranscript({ ownTranscriptPath: ctx.ownTranscriptPath, contextId: ctx.contextId });
  } catch {
    return { kind: 'unknown' };
  }
  if (!got || got.kind === 'unknown' || !Array.isArray(got.texts)) return { kind: 'unknown' };
  const present = new Set();
  const pointerOnly = new Set();
  for (const text of got.texts) {
    for (const tag of parseTagLines(text)) {
      if (tag.nonce !== tagNonce(ctx.contextId, tag.identity)) continue; // another context's tag
      if (tag.kind === 'head') present.add(tag.identity);
      else pointerOnly.add(tag.identity);
    }
  }
  for (const id of present) pointerOnly.delete(id);
  const out = { kind: 'transcript', present, pointerOnly };
  // Passed through for resolvePresence's cross-check when the reader reports them.
  if (Number.isInteger(got.carriers)) out.carriers = got.carriers;
  if (Number.isFinite(got.since)) out.since = got.since;
  return out;
}

// The reader for this context when the caller named none (see § Presence): the transcript reader
// for a Claude Code context, none for any other harness. `deps.readTranscript === null` opts out.
function readerFor(ctx, deps) {
  if (deps.readTranscript !== undefined) return deps.readTranscript ?? undefined;
  if (ctx?.harness !== 'claude') return undefined;
  return makeTranscriptReader({ tmpdir: deps.tmpdir });
}

// A reader that sees no carrier at all while the store holds a hook-written head committed inside
// its window, long enough ago for the harness to have written that head's carrier, has lost track
// of the format (or the harness dropped the injection): either way the transcript is not trusted.
function blindReader(fromTranscript, stored, now) {
  if (fromTranscript.carriers !== 0) return false;
  const since = fromTranscript.since ?? 0;
  return stored.hookHeadTimes.some(
    (at) => Number.isFinite(at) && at >= since && at <= now - CARRIER_WRITE_GRACE_MS,
  );
}

// Presence for one event: the transcript when it is known, else the marker store. When the
// transcript is known it is joined with the marker store's STOP-written records (a Stop reason has
// no tag lines, so a page it demanded or offered exists only there), and the current turn's
// in-flight markers always count as present (an attachment may not be on disk yet).
export function resolvePresence(ctx, deps = {}) {
  const fromTranscript = presence(ctx, { readTranscript: readerFor(ctx, deps) });
  if (fromTranscript.kind !== 'transcript') return markerPresence(ctx, deps);
  const stored = markerPresence(ctx, deps);
  const now = (deps.now ?? Date.now)();
  if (blindReader(fromTranscript, stored, now)) return stored;
  const inflight = ctx?.contextId ? inflightKeys(ctx, storeRoots(deps.tmpdir), now) : [];
  return {
    kind: 'transcript',
    present: new Set([...fromTranscript.present, ...stored.stopPresent, ...inflight]),
    offered: new Set([...fromTranscript.pointerOnly, ...stored.offered]),
  };
}

// ── select (pure) ────────────────────────────────────────────────────────────────────────────

// A tool event (or a ctx with touched paths and no text) answers path sources; anything else text.
const triggerOf = (ctx) =>
  ctx?.event === 'PostToolUse' || (ctx?.touchedPaths?.length && !ctx?.text) ? 'path' : 'text';

// Match every source answering this event's trigger, drop present identities, drop slugs another
// source claims, de-duplicate identities across sources (first source wins), apply each source's
// cap. Returns { trigger, sections: [{ source, def, shown, overflow }], overflow, failed }.
// No IO of its own (an adapter's `match` may read what it needs).
export function select(ctx, presenceInfo, sources) {
  const trigger = triggerOf(ctx);
  const present = presenceInfo?.present ?? new Set();
  const offered = presenceInfo?.offered ?? new Set();
  const live = (sources || []).filter((s) => s && (s.on ?? 'text') === trigger);
  const failed = [];
  const sections = [];
  let overflow = 0;
  if (trigger === 'text' && (!ctx?.text || ctx.relayedAgentTurn)) {
    return { trigger, sections, overflow, failed };
  }
  const claimedBy = new Map();
  for (const s of live) for (const slug of s.claims ?? []) claimedBy.set(slug, s.source);
  const taken = new Set();
  for (const def of live) {
    let matched;
    try {
      matched = def.match(ctx) || [];
    } catch (err) {
      failed.push({ source: def.source, error: String(err?.message ?? err) });
      continue; // a throwing adapter drops only itself
    }
    const fresh = [];
    for (const raw of matched) {
      if (!raw || (raw.key === undefined && !raw.pagePath)) continue;
      const id = entryIdentity(def.source, raw);
      if (raw.slug && claimedBy.has(raw.slug) && claimedBy.get(raw.slug) !== def.source) continue;
      if (present.has(id) || taken.has(id)) continue;
      taken.add(id);
      fresh.push({
        ...raw,
        id,
        source: def.source,
        key: raw.key ?? pageSlug(raw.pagePath),
        label: raw.label ?? String(raw.key ?? pageSlug(raw.pagePath)),
        previouslyOffered: offered.has(id),
      });
    }
    if (!fresh.length) continue;
    const shown = def.cap ? fresh.slice(0, def.cap) : fresh;
    const ov = fresh.length - shown.length;
    // A capped-out entry stays eligible: release it so a later source cannot hide it either.
    for (const e of fresh.slice(shown.length)) taken.delete(e.id);
    overflow += ov;
    sections.push({ source: def.source, def, shown, overflow: ov });
  }
  return { trigger, sections, overflow, failed };
}

// ── render (prompt / path) ───────────────────────────────────────────────────────────────────

function readPage(entry, { repoRoot, readFile = defaultRead }) {
  const file = entry.file ?? resolve(repoRoot ?? '.', entry.pagePath);
  return readFile(file);
}

// The body the per-page cap applies to, and its head byte count (what a marker records).
function pageBody(entry, text) {
  if (entry.stripped) return { body: String(splitFrontmatter(text).body).trimEnd(), fm: false };
  return { body: text, fm: true };
}

// Render a selection: per section the source's header then one block per entry. A page head is
// cut to PAGE_SEND_CAP; once `budget` is spent (one `ledger` shared by every section, and by
// several render calls when the caller passes one), the remaining pages become a pointer line
// each (the first page of an event is always sent). Inline banners cost no budget. Returns
// { sections:[{source, additionalContext, systemMessage}], additionalContext, systemMessage,
//   heads:[{id, source, key, bytes}], pointers:[{id, source, key}], dropped:[{id, error}] }.
export function render(selection, opts = {}) {
  const { budget = PROMPT_SEND_BUDGET, contextId = '' } = opts;
  const ledger = opts.ledger ?? { spent: 0 };
  const out = {
    sections: [],
    heads: [],
    pointers: [],
    dropped: [],
    failed: [...(selection?.failed ?? [])],
  };
  for (const section of selection?.sections ?? []) {
    const shown = [];
    let blocks = '';
    let pageIndex = 0;
    const heads = [];
    const pointers = [];
    for (const entry of section.shown) {
      if (!entry.pagePath) {
        const inline = String(entry.inline ?? '');
        blocks += `\n${tagLine(entry.source, entry.id, contextId, 'head')}\n${inline}\n`;
        heads.push({
          id: entry.id,
          source: entry.source,
          key: entry.key,
          bytes: Buffer.byteLength(inline, 'utf8'),
        });
        shown.push(entry);
        continue;
      }
      let text;
      try {
        text = readPage(entry, opts);
      } catch (err) {
        out.dropped.push({ id: entry.id, error: String(err?.message ?? err) });
        continue; // a page that cannot be read drops only itself
      }
      const { body, fm } = pageBody(entry, text);
      const { head, totalBytes } = pageHead(body, fm);
      const trimmed = capHead(head.trimEnd(), PAGE_SEND_CAP);
      const sent = Buffer.byteLength(trimmed, 'utf8');
      const rel = entry.pagePath;
      const i = pageIndex++;
      shown.push(entry);
      if ((i > 0 || ledger.spent > 0) && ledger.spent + sent > budget) {
        blocks += `\n===== ${rel} =====\n${tagLine(entry.source, entry.id, contextId, 'pointer')}\n${foldPointerLine(rel, totalBytes)}\n`;
        pointers.push({ id: entry.id, source: entry.source, key: entry.key });
        continue;
      }
      ledger.spent += sent;
      const rest = totalBytes - sent;
      const pointer = rest > 0 ? `\n${foldPointerLine(rel, rest)}` : '';
      blocks += `\n===== ${rel} =====\n${tagLine(entry.source, entry.id, contextId, 'head')}\n${trimmed}${pointer}\n`;
      heads.push({ id: entry.id, source: entry.source, key: entry.key, bytes: sent });
    }
    if (!shown.length) continue;
    let header;
    let systemMessage;
    try {
      header = section.def?.header ? section.def.header(shown, section.overflow, opts.ctx) : '';
      systemMessage = section.def?.systemMessage
        ? section.def.systemMessage(shown, section.overflow, opts.ctx)
        : `${section.source}: loaded ${shown.map((s) => s.label).join(', ')}`;
    } catch (err) {
      out.failed.push({ source: section.source, error: String(err?.message ?? err) });
      continue; // a broken header drops only its own section (nothing of it is committed)
    }
    out.heads.push(...heads);
    out.pointers.push(...pointers);
    out.sections.push({
      source: section.source,
      additionalContext: header + blocks,
      systemMessage,
    });
  }
  // Merged the way hook-dispatch.mjs mergeOutcomes merges separate loaders.
  out.additionalContext = out.sections
    .map((s) => s.additionalContext)
    .filter(Boolean)
    .join('\n\n');
  out.systemMessage = out.sections
    .map((s) => s.systemMessage)
    .filter(Boolean)
    .join(' · ');
  return out;
}

// ── renderStop (the reply reopen) ────────────────────────────────────────────────────────────

// The Stop reopen for a reply selection: today's demand planning (roster guard, head-byte budget,
// oversized first line offered not demanded, the first page always demanded), the short header
// (plan 5589), `Read <abs path> with limit N` pointers, optional pointers offered once per context,
// inline banners in full. The reason carries NO tag lines (it is shown to the operator). Returns null
// when there is nothing to demand (optional pages alone never reopen, plan 8632), else
// { reason, systemMessage, demanded, optional, roster, heads, offered, pointers: [] }.
export function renderStop(selection, opts = {}) {
  const { budget = PROMPT_SEND_BUDGET, repoRoot = '.', rosterGuard = ROSTER_GUARD } = opts;
  const entries = (selection?.sections ?? []).flatMap((s) => s.shown);
  const overflow = selection?.overflow ?? 0;
  const files = entries.filter((e) => e.pagePath);
  const inline = entries.filter((e) => !e.pagePath);
  const texts = new Map();
  const read = (e) => {
    if (!texts.has(e.id)) {
      let t = null;
      try {
        t = readPage(e, { repoRoot, readFile: opts.readFile });
      } catch {
        /* unreadable: no limit, no cost; the reopened Read reports it */
      }
      texts.set(e.id, t);
    }
    return texts.get(e.id);
  };
  let demandedFiles = [];
  let offeredFiles = [];
  const roster = files.length >= rosterGuard;
  if (roster) offeredFiles = files;
  else {
    let spent = 0;
    for (const e of files) {
      const text = read(e);
      const info =
        text === null ? { lines: null, bytes: 0 } : headReadLimit(text, { hasFrontmatter: true });
      if (info.oversized || (demandedFiles.length > 0 && spent + info.bytes > budget)) {
        offeredFiles.push(e);
        continue;
      }
      spent += info.bytes;
      demandedFiles.push({ ...e, headLines: info.lines });
    }
  }
  const optional = offeredFiles.filter((e) => !e.previouslyOffered);
  const demanded = [...demandedFiles, ...inline];
  if (demanded.length === 0) return null; // optional pages alone never reopen (plan 8632)

  const abs = (e) => resolve(repoRoot, e.pagePath);
  const header =
    `[wiki stop-loader · automated, not operator]` +
    (demandedFiles.length > 0
      ? ` Read ${demandedFiles.length > 1 ? 'each page' : 'the page'} head below (limit shown).`
      : '') +
    (roster ? ` Many subjects named: pointers below are optional.` : '') +
    ` End with your whole last reply again, fixed only where it conflicts; never mention this check.` +
    ` Durable learnings: page + wiki/log.md.` +
    (overflow > 0 ? ` (${overflow} more matched but were capped.)` : '') +
    '\n';
  const pointerLines = demandedFiles
    .map(
      (e) => `\n- ${e.label} → Read ${abs(e)}` + (e.headLines ? ` with limit ${e.headLines}` : ''),
    )
    .join('');
  const optionalLines =
    optional.length > 0
      ? `\n\nOptional (not demanded, read only if relevant):` +
        optional.map((e) => `\n- ${e.label} → ${abs(e)}`).join('')
      : '';
  const blocks = inline.map((e) => `\n${e.inline}\n`).join('');
  // No tag lines: the reason is shown to the operator (plan 5589). What a Stop demanded or offered
  // is recorded in the marker store only (commit); presence joins it with the transcript.
  const reason =
    header + pointerLines + optionalLines + (pointerLines && blocks ? '\n' : '') + blocks;
  const labels = demanded.map((e) => e.label).join(', ');
  const more = optional.length > 0 ? ` (+${optional.length} optional)` : '';
  const systemMessage = `📎 wiki stop-loader: loaded ${labels}${more}${overflow > 0 ? ` (+${overflow} more)` : ''}`;

  const heads = demanded.map((e) => {
    if (!e.pagePath)
      return {
        id: e.id,
        source: e.source,
        key: e.key,
        bytes: Buffer.byteLength(String(e.inline ?? ''), 'utf8'),
      };
    const text = read(e);
    let bytes = 0;
    if (text !== null) {
      const { body, fm } = pageBody(e, text);
      bytes = sentBytes(body, fm);
    }
    return { id: e.id, source: e.source, key: e.key, bytes };
  });
  return {
    reason,
    systemMessage,
    demanded,
    optional,
    roster,
    heads,
    offered: optional.map((e) => ({ id: e.id, source: e.source, key: e.key })),
    pointers: [],
    stop: true,
  };
}

// ── commit (the only marker writer) ──────────────────────────────────────────────────────────

function writeJson(dir, name, meta, flag) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), JSON.stringify(meta), { flag });
}

// Record what `rendered` sent. For each HEAD: create its in-flight marker for this turn
// exclusively; a marker another hook of this turn already created means that hook is sending the
// page, so this one has LOST it. Won heads get their heads marker `{hook, bytes, at}`. Pointers
// (a demoted page) are never marked. Optional Stop pointers in `rendered.offered` get an offered
// marker. No context id -> nothing written, every head won (no dedupe, today's rule).
export function commit(rendered, ctx, { tmpdir: tmp, now = Date.now, skip = new Set() } = {}) {
  const won = [];
  const lost = [];
  const heads = (rendered?.heads ?? []).filter((h) => !skip.has(h.id));
  if (!ctx?.contextId) return { won: heads.map((h) => h.id), lost };
  const roots = storeRoots(tmp);
  const t = now();
  const at = new Date(t).toISOString();
  const ctxInflight = markerDirFor(roots.inflight, ctx.contextId);
  const bucket = turnBucket(ctx.turnId);
  const turnDir = join(ctxInflight, bucket);
  // A context runs its turns one after another, so a new turn retires the earlier turns' dirs.
  if (ctx.turnId) {
    try {
      for (const name of readdirSync(ctxInflight)) {
        if (name !== bucket && name !== NO_TURN)
          rmSync(join(ctxInflight, name), { recursive: true, force: true });
      }
    } catch {
      /* none yet */
    }
  }
  for (const h of heads) {
    const name = encodeKey(h.id);
    let claimed = true;
    try {
      writeJson(turnDir, name, { hook: h.source, at }, 'wx');
    } catch (err) {
      if (err?.code === 'EEXIST') {
        claimed = false;
        if (!ctx.turnId) {
          // A no-turn marker only holds while fresh; an old one belongs to an earlier turn.
          try {
            if (t - statSync(join(turnDir, name)).mtimeMs >= NO_TURN_INFLIGHT_TTL_MS) {
              writeJson(turnDir, name, { hook: h.source, at }, 'w');
              claimed = true;
            }
          } catch {
            claimed = true; // vanished under us: nobody else holds it
          }
        }
      }
      // any other write error: fail open (inject; the page may arrive twice, never zero times)
    }
    if (!claimed) {
      lost.push(h.id);
      continue;
    }
    won.push(h.id);
    try {
      const meta = { hook: h.source, bytes: h.bytes ?? 0, at };
      if (rendered?.stop) meta.stop = true; // a Stop-demanded page: see markerPresence
      if (ctx.run) meta.run = ctx.run; // who the run was (plan 6591)
      writeJson(markerDirFor(roots.heads, ctx.contextId), name, meta, 'w');
    } catch {
      /* best effort: a failed marker only means a later re-inject */
    }
  }
  for (const o of rendered?.offered ?? []) {
    try {
      writeJson(
        markerDirFor(roots.offered, ctx.contextId),
        encodeKey(o.id),
        { hook: 'wiki-stop-offered', bytes: 0, at },
        'w',
      );
    } catch {
      /* best effort */
    }
  }
  return { won, lost };
}

// ── whole-event drivers ──────────────────────────────────────────────────────────────────────

// presence -> select -> render -> commit for a prompt or path event. A head another parallel hook
// of this turn won is treated as present and the event is rendered again without it (bounded: each
// round removes at least one entry). Returns the final `rendered` (empty sections when nothing).
// `deps.ledger` ({ spent }) lets several events share one send budget (the Codex adapter's
// per-file path loop does not; a caller that wants one budget across calls passes one).
export function evaluate(ctx, sources, deps = {}) {
  const start = deps.ledger?.spent ?? 0;
  let ledger;
  const rendered = drive(ctx, sources, deps, (sel) => {
    ledger = { spent: start }; // every round renders from the same starting spend
    return render(sel, { ...deps, ctx, contextId: ctx.contextId, ledger });
  });
  if (deps.ledger && ledger) deps.ledger.spent = ledger.spent;
  return rendered;
}

// The same for a Stop event; returns renderStop's result or null. No reopen without a context id.
export function evaluateStop(ctx, sources, deps = {}) {
  if (!ctx?.reopenAllowed) return null;
  return drive(ctx, sources, deps, (sel) => renderStop(sel, { ...deps, contextId: ctx.contextId }));
}

// Each round that loses a head adds it to `present`, and select() never offers a present id, so a
// lost id is always NEW to `present`: it grows by at least one id per round and every id it gains
// is a matched entry. Rounds therefore never exceed the number of matched entries plus one, with
// no counter to tune. The progress check below enforces that property: a commit that reports no
// new lost id (a store that misbehaves) ends the loop at once instead of repeating the round.
// `deps.commit` replaces the store commit (a test seam).
function drive(ctx, sources, deps, renderFn) {
  const commitFn = deps.commit ?? commit;
  const base = resolvePresence(ctx, deps);
  const present = new Set(base.present);
  const won = new Set();
  for (;;) {
    const selection = select(ctx, { present, offered: base.offered }, sources);
    const rendered = renderFn(selection);
    if (!rendered) return null;
    const { won: w, lost } = commitFn(rendered, ctx, { ...deps, skip: won });
    for (const id of w) won.add(id);
    if (!lost.length) return rendered;
    const known = present.size;
    for (const id of lost) present.add(id);
    if (present.size === known) return rendered; // no progress: the next round would repeat this one
  }
}
