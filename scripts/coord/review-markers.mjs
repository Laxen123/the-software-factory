// Shared session ownership, findings and verdict vocabularies.
import { errText } from './coord-git.mjs';

const SESSION_ENTRY_BASENAME_SHAPE = String.raw`\d{4}-\d{2}-\d{2}`;
const SESSION_ENTRY_BASENAME_RX = new RegExp(`^${SESSION_ENTRY_BASENAME_SHAPE}-.+\\.md$`, 'i');

// plan 642: one predicate for "is this the frozen pre-205 handoff archive?". Plan 639 relocated
// the 738 KB pre-205 history to handoff/sessions/archive/handoff-pre-205-history.md. Close-out /
// review writes must NEVER resolve to or mutate that subtree, and `git grep`'s lexical order
// (archive/… sorts AFTER every 2026-* entry) would otherwise let it win the old
// `hits[hits.length-1]`. Shared by pickSessionFile's filter + the close-out write guard so "what
// counts as archive" has exactly one definition. `paths` (a LEGACY_PATHS-shaped
// `{ sessionsDir, … }`) is a REQUIRED parameter — see this file's header note.
export function isArchiveSessionPath(p, paths) {
  return String(p || '').includes(`${paths.sessionsDir}/archive/`);
}

export function isSessionEntryPath(p) {
  return SESSION_ENTRY_BASENAME_RX.test(
    String(p || '')
      .split('/')
      .pop() || '',
  );
}

// plan 2838: the ONE pathspec every session-entry grep uses — `*.md` only (no sidecars), with
// the frozen pre-205 archive excluded (plan 642). Shared by record-marker-cli.findSessionFile and
// done-worktree.findSessionFileUncached so the two programs' resolution can never fork. Note git
// pathspecs match `*` across `/` by default, so this also covers any nested entry.
export function sessionEntryPathspec(paths) {
  return [`${paths.sessionsDir}/*.md`, `:(exclude)${paths.sessionsDir}/archive/`];
}

// plan 2838: the slug-independent form of the Branch line — "does this entry declare a branch at
// all?", which is how a LEGACY entry (no Branch line, so genuinely un-attributable) is told from
// another session's entry (a Branch line that the anchored pass already proved is not ours).
// Deliberately matches EVERY committed Branch form, not just the backticked worktree one:
// `**Branch:** none — …` and `**Branch:** resuming in existing worktree …` are both live on
// origin/master, and treating either as "legacy, therefore claimable" is the same hijack this
// plan closes. ERE, line-anchored.
export const SESSION_BRANCH_LINE_PATTERN = '^\\*\\*Branch:\\*\\*';

// plan 2838: every session entry claim-plan writes carries a structured ownership line,
// `**Branch:** \`worktree-<slug>\`` (2201 of 2296 live entries at spec-pass; the ~95 without it
// predate the line). Matching that ANCHORED form instead of a bare slug substring is the
// difference between "this session OWNS the slug" and "some file mentions the slug". Anchored
// means LINE-anchored: a plain fixed-string match would also fire on prose anywhere in a sibling
// entry that quotes the line. The slug sits in backticks ANYWHERE on that line rather than
// immediately after the label, because a real committed form is `**Branch:** resuming in
// existing worktree \`worktree-<slug>\` at …` — requiring the label-adjacent form would strand
// it. The backticks are load-bearing on both sides: without the closer, `worktree-2838-Foo`
// would also anchor `worktree-2838-Foo-extra`.
export function sessionEntryAnchor(slug) {
  // Slugs are ASCII letters/digits/._- (claim-plan-lib.assertSlugCharset), so `.` is the only
  // metacharacter that can appear — escape it rather than trusting the charset to hold forever.
  const safe = String(slug).replace(/[.[\]{}()*+?^$|\\]/g, '\\$&');
  return `${SESSION_BRANCH_LINE_PATTERN}.*\`worktree-${safe}\``;
}

// plan 2838: the owner a session entry declares for ITSELF, read from its own first Branch line.
// Returns the slug when that line names a `worktree-<slug>`; '' when the line exists but declares
// no worktree (`**Branch:** none — …`); null when the entry has no Branch line at all (legacy).
// The '' / null distinction matters: null is "unknown, cannot judge", '' is "explicitly no
// worktree" — neither is a conflict, but only null is claimable by the resolver's fallback.
export function sessionEntryOwnerSlug(content) {
  const line = String(content || '').match(/^\*\*Branch:\*\*.*$/m);
  if (!line) return null;
  const text = line[0].replace(/^\*\*Branch:\*\*/, '');
  const m = text.match(/`worktree-([^`]+)`/);
  if (!m) return '';
  // re-review 2838 [0]/[1]: a `**Branch:** none` line may still MENTION a worktree in its prose
  // — `**Branch:** none — … One throwaway worktree \`worktree-562-…\` was cut …` and
  // `**Branch:** (none yet … a \`worktree-skane-hero-photos\` is created …` are both committed.
  // Those sessions declare NO worktree; reading the historical mention as ownership would let a
  // live branch of that name resolve onto their entry — the very hijack this plan closes. A
  // `none` BEFORE the first backticked worktree is the declaration; anything after it is prose.
  if (/\bnone\b/i.test(text.slice(0, m.index))) return '';
  return m[1];
}

// plan 642/2838: rank the session-entry hits in the raw stdout of a `git grep -l … --
// handoff/sessions/*.md`, OLDEST first. Three defenses against the 639-exposed mis-resolution
// where the archived pre-205 history captured the close-out write (134 land, session 555:
// flipped an unrelated archived plan to ✅ COMPLETED, left the real entry stuck IN PROGRESS,
// pulled stale carry-forwards):
//   1. drop anything under handoff/sessions/archive/ — belt-and-suspenders for the callers'
//      `:(exclude)…` pathspec, so a git build that ignores the magic pathspec still can't
//      surface the archive.
//   2. plan 2838: drop anything that is not a `.md` ENTRY — the same belt for the `*.md` half of
//      sessionEntryPathspec (see isSessionEntryPath for the incident).
//   3. order by (date prefix, session number) instead of lexically, so a multi-session plan (K=3
//      retry queue, re-pickup) resolves to the latest session rather than whichever sorts last
//      (e.g. session-9 vs session-100).
// Pure (no I/O) — the `git grep` stays in the callers.
export function rankSessionFiles(grepOutput, paths) {
  const hits = String(grepOutput || '')
    .split('\n')
    .filter(Boolean)
    // plan 1286: callers now grep origin/master as well as HEAD (record-review lands via the
    // coord-checkout push, so origin is the marker's source of truth) — strip either ref prefix.
    .map((l) => l.replace(/^(?:HEAD|origin\/master):/, ''))
    .filter((p) => !isArchiveSessionPath(p, paths))
    .filter((p) => isSessionEntryPath(p));
  const key = (p) => {
    const base = p.split('/').pop() || '';
    const dm = base.match(/(\d{4}-\d{2}-\d{2})/);
    // Per-plan entries are `-session-<N>[drain]` (601, 601drain → 601). A non-numbered file (the
    // drain's shared `-session-drain-orchestrate.md` meta-log, which mentions many plan slugs)
    // gets sess=0 ON PURPOSE so it can never out-rank a real numbered per-plan entry on the same
    // date — flipping that shared log's first Status line would be the same wrong-file
    // corruption this resolver exists to prevent.
    const sm = base.match(/-session-(\d+)/);
    return { date: dm ? dm[1] : '', sess: sm ? parseInt(sm[1], 10) : 0, path: p };
  };
  return hits
    .map(key)
    .sort((a, b) => {
      if (a.date !== b.date) return a.date < b.date ? -1 : 1;
      if (a.sess !== b.sess) return a.sess - b.sess;
      return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
    })
    .map((k) => k.path);
}

// plan 642: choose the CURRENT (most-recent) session entry from a grep's raw stdout. The thin
// most-recent-wins tip of rankSessionFiles — see resolveSessionEntry for the resolution PROTOCOL
// (anchored first, ambiguity refused) that both programs now drive.
export function pickSessionFile(grepOutput, paths) {
  const ranked = rankSessionFiles(grepOutput, paths);
  return ranked.length ? ranked[ranked.length - 1] : null;
}

// plan 2838: the shared session-entry RESOLUTION PROTOCOL, driven by both record-marker-cli
// (every record-*/repin write) and done-worktree (the reviewSeam + FINDINGS_OPEN land gates), so
// a mis-resolve can neither clobber a stranger's record nor pass a land on their dispositions.
// `grep(pattern, pathspec)` is the caller's ref-bound `git grep -l -F <pattern> <ref> --
// <pathspec…>`, returning stdout ('' on no match — the caller swallows git's exit-1).
//
// Returns { sf, candidates, anchored, ambiguous }:
//
//   1. ANCHORED (the normal path). Entries whose own `**Branch:**` line names this slug. More
//      than one is LEGITIMATE — a re-pickup / retry writes a fresh entry per session for the
//      same plan — and plan 642's most-recent-wins is exactly right there, so this path never
//      refuses. That is the deliberate reading of "genuinely ambiguous": an anchored hit is a
//      session ASSERTING ownership of the slug, and a slug maps to exactly one plan.
//   2. FALLBACK (legacy entries predating the Branch line). Bare mentions, where a hit proves
//      only that some file names the slug — the dangerous class. Any mention that HAS a Branch
//      line is dropped: the anchored pass already proved that line does not name us, so the
//      entry demonstrably belongs to another session. What survives is legacy-only, and >1 of
//      those is un-disambiguatable → `ambiguous`, for the caller to refuse loudly. A silent
//      most-recent tiebreak here is what turned a mis-resolve into a clobber.
export function resolveSessionEntry(grep, slug, paths, readEntry = null) {
  const none = { sf: null, candidates: [], anchored: false, ambiguous: false, ownerConflict: null };
  if (!slug) return none;
  const spec = sessionEntryPathspec(paths);

  // The anchored grep is a cheap PREFILTER, not the authority (re-review 2838 [0]/[1]): a regex
  // cannot tell `**Branch:** \`worktree-X\`` from `**Branch:** none — … \`worktree-X\` was cut …`,
  // and both are committed. Re-derive each candidate's owner from the file with the same parser
  // assertSessionEntryOwner uses, so a session that declares NO worktree can never be captured by
  // its own prose. Without a reader the grep stands alone — the pre-verification behaviour.
  let anchored = rankSessionFiles(grep(sessionEntryAnchor(slug), spec, 'regex'), paths);
  const ranked = anchored;

  const rejected = [];
  if (anchored.length && typeof readEntry === 'function') {
    anchored = anchored.filter((p) => {
      let owner;
      try {
        owner = sessionEntryOwnerSlug(readEntry(p));
      } catch {
        rejected.push({ path: p, reason: 'unreadable' }); // cannot prove ownership
        return false;
      }
      if (owner === slug) return true;
      rejected.push({ path: p, reason: 'owner' });
      return false;
    });
  }
  if (anchored.length) {
    return {
      sf: anchored[anchored.length - 1],
      candidates: anchored,
      anchored: true,
      ambiguous: false,
      ownerConflict: null,
      ranked,
      rejected,
    };
  }

  // review round 3 (939d7d): every return below keeps `rejected`, so a ref whose anchored candidates
  // were ALL dropped still hands them to the chain walk instead of losing them.
  const unresolved = { ...none, ranked, rejected };
  const mentions = rankSessionFiles(grep(slug, spec, 'fixed'), paths);
  if (!mentions.length) return unresolved;
  // Restricting the pathspec to the mention set keeps this to one extra grep over ≤N files.
  const declared = new Set(
    rankSessionFiles(grep(SESSION_BRANCH_LINE_PATTERN, mentions, 'regex'), paths),
  );
  const legacy = mentions.filter((p) => !declared.has(p));
  if (!legacy.length) return unresolved;
  if (legacy.length > 1) {
    return {
      sf: null,
      candidates: legacy,
      anchored: false,
      ambiguous: true,
      ownerConflict: null,
      rejected,
    };
  }
  return {
    sf: legacy[0],
    candidates: legacy,
    anchored: false,
    ambiguous: false,
    ownerConflict: null,
    rejected,
  };
}

// plan 2838, review [5]/[13]/[15]/[18]: the resolver's OWN answer, re-checked against the
// resolved entry's self-declared owner. `readEntry(path) → content | null`.
//
// Why this exists on top of resolveSessionEntry: the two greps above prove a NEGATIVE (no entry
// anchors this slug, and the surviving fallback candidate declares no branch), which is only as
// good as the grep. This re-derives the POSITIVE from the file itself, so a mismatch refuses
// however the entry was reached. It is also the half that protects the LEGACY population: all
// 1093 committed sidecars predate the `slug` stamp and are therefore un-ownable by
// sidecarOwnerConflict, but their sibling ENTRIES have carried the Branch line all along. Returns
// the resolution with `ownerConflict: {path, owner}` set when the entry belongs to someone else —
// callers refuse on it exactly as they do on `ambiguous`.
export function assertSessionEntryOwner(resolution, slug, readEntry) {
  if (!resolution?.sf || typeof readEntry !== 'function') return resolution;
  let content;
  try {
    content = readEntry(resolution.sf);
  } catch {
    return resolution; // unreadable → cannot judge; the caller's own gates still apply
  }
  const owner = sessionEntryOwnerSlug(content);
  // null (no Branch line) and '' (declares no worktree) are both "not a conflict" — only a
  // Branch line naming a DIFFERENT worktree slug is.
  if (!owner || owner === slug) return resolution;
  return { ...resolution, sf: null, ownerConflict: { path: resolution.sf, owner } };
}

export function resolveSessionChainOverRefs({
  refs,
  slug,
  paths,
  tool,
  report,
  grepFor,
  readEntryFor,
}) {
  const carried = [];
  for (const ref of refs) {
    const readEntry = readEntryFor(ref);
    let r;
    try {
      r = assertSessionEntryOwner(
        resolveSessionEntry(grepFor(ref), slug, paths, readEntry),
        slug,
        readEntry,
      );
    } catch (e) {
      report(sessionEntryLookupErrorMessage(tool, slug, ref, e));
      return null;
    }
    if (r.ambiguous) {
      report(ambiguousSessionEntryMessage(tool, slug, r.candidates));
      return null;
    }
    if (r.ownerConflict) {
      report(sessionEntryOwnerMessage(tool, slug, r.ownerConflict));
      return null;
    }
    if (r.sf) {
      return {
        sf: r.sf,
        entries: markerWalkEntries(r, carried, paths),
        anchored: Boolean(r.anchored),
        ref,
      };
    }
    carried.push(...(r.rejected || []));
  }
  const unreadable = carried.find((x) => x.reason === 'unreadable');
  if (unreadable) {
    report(
      sessionEntryLookupErrorMessage(tool, slug, refs.join(', '), {
        message: `${unreadable.path} anchors this slug but could not be read`,
      }),
    );
  }
  return null;
}

function markerWalkEntries(r, carried, paths) {
  const why = new Map();
  for (const x of [...carried, ...(r.rejected || [])]) {
    if (why.get(x.path) !== 'unreadable') why.set(x.path, x.reason);
  }
  if (!r.anchored) {
    // a legacy resolution is a single bare mention; only a candidate nobody could READ halts it
    const halts = [...why]
      .filter(([, reason]) => reason === 'unreadable')
      .map(([path, halt]) => ({ path, halt }));
    return [...halts, r.sf];
  }
  const own = r.ranked || r.candidates;
  const ranked = carried.length
    ? rankSessionFiles([...new Set([...own, ...carried.map((x) => x.path)])].join('\n'), paths)
    : own;
  const at = ranked.indexOf(r.sf);
  const out = [];
  for (let i = ranked.length - 1; i >= 0; i--) {
    const halt = why.get(ranked[i]);
    if (!halt) out.push(ranked[i]);
    else if (i <= at || halt === 'unreadable') out.push({ path: ranked[i], halt });
  }
  return out;
}

// ── plan 4021 review rounds 2+3: the ONE strict read classification ─────────────────────────
// ABSENCE is only (a) git saying the path or the ref does not exist, or (b) the filesystem saying
// ENOENT while an lstat of the SAME path also finds nothing. Everything else — a dangling symlink
// (reads ENOENT, yet the link is there), ENOTDIR, EACCES, EISDIR, a corrupt object, a spawn
// failure — means "could not find out", and every marker / findings reader treats it as an ERROR
// that halts, never as "nothing recorded" (review 4fcf38/2a36b2/5ffd98/41f896/8a3528/33ce2a).
//
// Why not import seam-guard-lib.mjs's PATH_ABSENT_RX (review 3f6485): Rule 3 of
// docs/coord/scripts-layout.md forbids a scripts/coord/ module from importing anything
// outside scripts/coord/. This is therefore the single copy that record-marker-cli, record-review
// and done-worktree all route through; it is a superset of that regex (it also knows the
// missing-REF wordings `git show` and `git grep` print).
const GIT_PATH_ABSENT_RX =
  /does not exist in '|exists on disk, but not in '|invalid object name|not a valid object name|unknown revision|unable to resolve revision/i;
export function isGitPathAbsentError(e) {
  return GIT_PATH_ABSENT_RX.test(errText(e));
}

// `git grep -l` exits 1 with no output on no match, and a missing ref is absence too. Any other
// failure (a corrupt tree, a spawn error) is not a search result at all.
export function gitGrepNoMatch(e) {
  const quiet = !String(e?.stdout || '').trim() && !String(e?.stderr || '').trim();
  return (e?.status === 1 && quiet) || isGitPathAbsentError(e);
}

// The grep wrapper both programs hand resolveSessionChainOverRefs: '' on no match, rethrow the rest.
export function grepOrNoMatch(runGrep) {
  try {
    return runGrep();
  } catch (e) {
    if (gitGrepNoMatch(e)) return '';
    throw e;
  }
}

// `probeLink()` is the caller's lstat of the path that failed to read (injected: no I/O here).
export function isFsPathAbsentError(e, probeLink) {
  if (e?.code !== 'ENOENT' || typeof probeLink !== 'function') return false;
  try {
    probeLink();
    return false; // something IS at the path — a dangling symlink reads ENOENT
  } catch (l) {
    return l?.code === 'ENOENT';
  }
}

export function originFirstCandidates(showOrigin, readTree, { strict = false, probeTree } = {}) {
  const out = [];
  try {
    out.push(showOrigin());
  } catch (e) {
    if (strict && !isGitPathAbsentError(e)) throw e;
  }
  try {
    out.push(readTree());
  } catch (e) {
    if (strict && !isFsPathAbsentError(e, probeTree)) throw e;
  }
  return out;
}

const MARKER_TRAILING_TOKEN_RX =
  /^\s+(?:scope-narrowed\[excluded=\d+\]|review-round:\d+|past-cap-reason="(?:\\.|[^"\\])*")/;
function markerTrailingTokens(rest) {
  let kept = '';
  let tail = String(rest || '');
  for (let m = MARKER_TRAILING_TOKEN_RX.exec(tail); m; m = MARKER_TRAILING_TOKEN_RX.exec(tail)) {
    tail = tail.slice(m[0].length);
    if (Object.values(MARKER_FAMILIES).some((f) => markerRegExp(f).test(m[0]))) break;
    kept += m[0];
  }
  return kept;
}

export function sessionEntryOwnerMessage(tool, slug, conflict) {
  return (
    `${tool}: REFUSED — the only session entry matching "${slug}" belongs to ANOTHER session:\n` +
    `  ${conflict.path}\n` +
    `  its **Branch:** line declares \`worktree-${conflict.owner}\`\n` +
    `Writing there would record onto that session's entry (and replace its findings sidecar) — ` +
    `plan 2838's observed incident. Nothing was written. Record your own claim session entry ` +
    `first, or add a \`**Branch:** \\\`worktree-${slug}\\\`\` line to the entry that owns this slug.`
  );
}

// plan 4021 review round 3 (5ffd98/41f896): the refusal a session-entry lookup prints when a ref
// could not be searched or read. Git's own last diagnostic line is kept as the reason.
export function sessionEntryLookupErrorMessage(tool, slug, ref, e) {
  const lines = String(e?.stderr || e?.message || e || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  return (
    `${tool}: REFUSED — could not look up the session entry for "${slug}" on ${ref}: ` +
    `${lines[lines.length - 1] || 'unknown error'}. A lookup that fails is not "no entry there", so ` +
    `no older ref was consulted and nothing was decided from it. Re-run once the ref reads cleanly ` +
    `(e.g. after \`git fetch origin\`).`
  );
}

// plan 2838: the ONE ambiguity refusal message — every candidate NAMED, plus the concrete remedy,
// so the operator is not left guessing which entry the tool would have written to.
export function ambiguousSessionEntryMessage(tool, slug, candidates) {
  return (
    `${tool}: AMBIGUOUS session entry for slug "${slug}" — ${candidates.length} legacy entries ` +
    `mention it and none anchors it with a \`${sessionEntryAnchor(slug)}\` line:\n` +
    candidates.map((c) => `  - ${c}`).join('\n') +
    `\nRefusing rather than silently picking the most-recent one (plan 2838: that tiebreak once ` +
    `overwrote a sibling session's dispositioned findings). Add the \`**Branch:**\` line to the ` +
    `entry that actually owns this slug, then re-run.`
  );
}

export function sameCommitSha(a, b) {
  const x = String(a || '').toLowerCase();
  const y = String(b || '').toLowerCase();
  if (x.length < 7 || y.length < 7) return false;
  return x.startsWith(y) || y.startsWith(x);
}

// ── plan 2042: the ONE parameterized sha-pinned marker family ─────────────────────
// Three session-entry markers share one grammar — `<Label>: <VERDICT>[:detail] @ <sha>` (sha =
// the branch HEAD the verdict covered, 7–64 hex — sha1 today, sha256-safe) — and one lifecycle
// (record → staleness-guarded parse → mechanical repin). `resultField` names the verdict key
// each family's parsed object exposes (wiki's historical contract says `decision`, the others
// `verdict`).
// ── plan 2162: review PROVENANCE vocabulary (referenced by the review family below) ──
// The review method token records HOW a review ran so the land gate (and any audit) can tell a
// full /claude-review fan-out from the single-agent substitute a dispatched subagent falls back
// to (it has no Workflow tool).
// REVIEW_METHODS itself is derived from REVIEW_ENGINES below (plan 5364).
// plan 5364 (finding 4): the review ENGINE table — the ONE home of what each review engine is,
// so the round-cap guard (launch detection), record-review (method inference) and the fan-out
// list below read one copy instead of three. Rows:
//   name       the --review-method token
//   fanOut     finder/verifier/adjudicator counts are MEANINGFUL for this engine (a real fan-out)
//   cli        basename of the CLI script that launches it, or null (gpt-review.mjs is a plain
//              runner with its own round-cap enforcement; the Workflow engines have no script)
//   workflow   Workflow/slash name that launches it, or null. CLI-basename and Workflow-name
//              launches are DIFFERENT detections and stay apart (see the lookups below)
//   statsShape (parsed stats.json) => boolean — recognises THIS engine's stats file, or null when
//              the engine leaves no distinguishing stats (code-review counts are hand-supplied).
//              gpt-review.mjs writes `claudeArm` on EVERY exit-0 stats.json and copy-review writes
//              gpt-review's shape under identity.kind 'copy-bundle'; the claude-review return is
//              `{findings, stats}` (or the bare stats object) and never carries either marker.
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isGptReviewStats = (parsed) =>
  isObject(parsed) && (isObject(parsed.claudeArm) || parsed.identity?.kind === 'copy-bundle');
const isClaudeReviewStats = (parsed) =>
  isObject(parsed) &&
  !isGptReviewStats(parsed) &&
  (isObject(parsed.stats) ? 'verifierAgents' in parsed.stats : 'verifierAgents' in parsed);
// plan 6059: /sonnet-review was renamed /claude-review. THE one legacy alias table: an old name a
// record, a --review-method flag, a Workflow name or a launch command may still carry, mapped to
// its current engine name. Every reader that compares a review lane / method / workflow name goes
// through canonicalReviewLane (or an engine lookup below, which calls it), never a bare string
// compare against the old name. Writers emit the current name only.
export const REVIEW_LANE_ALIASES = Object.freeze({ 'sonnet-review': 'claude-review' });
export const canonicalReviewLane = (name) =>
  typeof name === 'string' && Object.hasOwn(REVIEW_LANE_ALIASES, name)
    ? REVIEW_LANE_ALIASES[name]
    : name;
export const REVIEW_ENGINES = [
  {
    name: 'claude-review',
    fanOut: true,
    cli: null,
    workflow: 'claude-review',
    statsShape: isClaudeReviewStats,
  },
  { name: 'code-review', fanOut: true, cli: null, workflow: 'code-review', statsShape: null },
  {
    name: 'gpt-review',
    fanOut: true,
    cli: 'gpt-review.mjs',
    workflow: null,
    statsShape: isGptReviewStats,
  },
];
// The two NON-engine provenance tiers a record may carry (plan 5364): not a fan-out engine, so
// they are not in REVIEW_ENGINES; kept as one named constant beside the derivation.
const REVIEW_PROVENANCE_TIERS = ['substitute', 'self-read'];
export const REVIEW_METHODS = [...REVIEW_ENGINES.map((e) => e.name), ...REVIEW_PROVENANCE_TIERS];
export const reviewEngineByName = (name) => {
  const canon = canonicalReviewLane(name);
  return REVIEW_ENGINES.find((e) => e.name === canon) ?? null;
};
export const reviewEngineByCliBasename = (base) =>
  REVIEW_ENGINES.find((e) => e.cli !== null && e.cli === base) ?? null;
export const reviewEngineByWorkflowName = (name) => {
  const canon = canonicalReviewLane(name);
  return REVIEW_ENGINES.find((e) => e.workflow !== null && e.workflow === canon) ?? null;
};
// The engine whose stats file this is, or null when none (or several) claim it — never a guess.
export function inferReviewEngineFromStats(parsed) {
  const hits = REVIEW_ENGINES.filter((e) => e.statsShape && e.statsShape(parsed));
  return hits.length === 1 ? hits[0].name : null;
}

export const REVIEW_FANOUT_METHODS = REVIEW_ENGINES.filter((e) => e.fanOut).map((e) => e.name);

export const REVIEW_PROVENANCE_UNDECLARED = 'provenance undeclared';

export const MARKER_FAMILIES = {
  review: {
    label: 'Review',
    verdicts: ['PASS', 'NITS', 'BUGS-FOUND'],

    undeclaredDetailHint: REVIEW_PROVENANCE_UNDECLARED,

    hasDetail: true,
    resultField: 'verdict',
  },
  wiki: {
    label: 'Wiki',
    verdicts: ['WROTE', 'SKIP'],
    hasDetail: true,
    resultField: 'decision',
  },
  conclusion: {
    label: 'Conclusion',
    verdicts: ['UPHELD', 'REFUTED', 'UNDERDETERMINED'],
    hasDetail: true,
    resultField: 'verdict',
  },
  // plan 4219: an independent judge's verdict on the branch's live pages. PASS-NOTES is listed
  // before PASS so the alternation never settles on the shorter prefix. The detail names the
  // judge, the recipes it covered and the evidence directory.
  liveCheck: {
    label: 'LiveCheck',
    verdicts: ['PASS-NOTES', 'PASS', 'FAIL', 'BLOCKED', 'SKIP'],
    hasDetail: true,
    resultField: 'verdict',
  },
  acceptance: {
    label: 'Acceptance',
    verdicts: ['ALL-MET', 'GAPS', 'NOTHING-TO-COMPARE'],
    hasDetail: true,
    resultField: 'verdict',
  },
};

// ── plan 2743: the rebase-STABLE half of a marker's identity ──────────────────────
// A marker pinned to the branch tip sha alone is invalidated by every rebase, and plan 1528's
// mechanical re-pin heals that by pushing a commit to master — which advances master, which
// invalidates the rebase base of every land currently prepping, including the one that just
// emitted it. So the marker carries a SECOND, rebase-stable identity alongside the sha: the range
// patch-id (land-lib.rangePatchId — the branch's whole content-diff vs its merge-base with
// origin/master), written as a trailing ` patch-id:<value>` token:
//
//   Review: PASS:claude-review f=6 v=4 adj=1 @ <sha> patch-id:<hex|empty>
//
// The token is OPTIONAL in the grammar — the same backward-compat trick plan 2162 used for the
// detail group. A legacy sha-only marker still parses (patchId null) and still takes the
// plan-1528 repin path unchanged; forward-only migration, no backfill.
//
// The value vocabulary is exactly rangePatchId's return domain: a hex digest, or the literal
// 'empty' it emits for an empty diff (git patch-id prints nothing on empty input, and two empty
// ranges must still compare equal). Anything else is refused at write time by
// normalizeMarkerPatchId rather than written as a token the parser reads back as null.
const PATCH_ID_VALUE = '[0-9a-f]{6,64}|empty';
const PATCH_ID_GROUP = `(?:\\s+patch-id:(${PATCH_ID_VALUE}))?`;
const PATCH_ID_VALUE_RX = new RegExp(`^(?:${PATCH_ID_VALUE})$`, 'i');

// Pure: the writable form of a patch-id token value, or null when it is absent or outside the
// vocabulary above. Strict on purpose — a value carrying whitespace, an '@' or a newline would
// break the one-line marker grammar, and a merely-unrecognised one would be written but read back
// as null (a marker that silently disagrees with itself).
export function normalizeMarkerPatchId(value) {
  const s = String(value ?? '')
    .trim()
    .toLowerCase();
  return PATCH_ID_VALUE_RX.test(s) ? s : null;
}

export function markerRegExp(family) {
  const detail = family.hasDetail ? '(?::([^\\n@]*))?' : '';
  return new RegExp(
    `${family.label}:\\s*(${family.verdicts.join('|')})${detail}\\s*@\\s*([0-9a-f]{7,64})\\b${PATCH_ID_GROUP}`,
    'gi',
  );
}

export function parseMarkerAny(family, text) {
  if (!text) return null;
  let last = null;
  for (const m of String(text).matchAll(markerRegExp(family))) {
    // plan 2743: `patchId` is ALWAYS present on the result (null for a legacy sha-only marker) so
    // every consumer can test one uniformly-shaped field instead of guessing whether the key
    // exists.
    last = family.hasDetail
      ? {
          [family.resultField]: m[1].toUpperCase(),
          detail: (m[2] || '').trim(),
          sha: m[3].toLowerCase(),
          patchId: normalizeMarkerPatchId(m[4]),
        }
      : {
          [family.resultField]: m[1].toUpperCase(),
          sha: m[2].toLowerCase(),
          patchId: normalizeMarkerPatchId(m[3]),
        };
  }
  return last;
}

export function markerIdentityMatch(
  recordedSha,
  recordedPatchId,
  currentSha,
  headPatchId = null,
  seedOnlyDelta = null,
  deltaCarry = null,
) {
  if (!currentSha) return null;
  if (sameCommitSha(recordedSha, currentSha)) return 'sha';
  const recorded = normalizeMarkerPatchId(recordedPatchId);
  if (recorded) {
    const head = normalizeMarkerPatchId(
      typeof headPatchId === 'function' ? headPatchId() : headPatchId,
    );
    if (head && head === recorded) return 'patch-id';
  }
  if (seedOnlyDelta && recordedSha) {
    const ok =
      typeof seedOnlyDelta === 'function' ? seedOnlyDelta(recordedSha, currentSha) : seedOnlyDelta;
    if (ok) return 'seed-only';
  }
  if (deltaCarry && recordedSha) {
    // plan 4668: a failed classifier leaves the marker stale.
    try {
      const ok =
        typeof deltaCarry === 'function' ? deltaCarry(recordedSha, currentSha) : deltaCarry;
      if (ok === true) return 'delta-carry';
    } catch {
      return null;
    }
  }
  return null;
}

const VALID_DISPOSITION_TYPES = new Set(['plan', 'fixed', 'wontfix', 'deferred-by-tag']);

// Exported since plan 3623 round 2: review-fix-brief needs the SAME identity contract the land
// gate canonicalizes against, and was hand-rolling a second copy of it. Two copies of "what makes
// a finding well-formed" is exactly how a brief comes to omit a blocker findingsGate still halts
// on.
export function normalizeFindingIdentity(finding) {
  const file = typeof finding?.file === 'string' ? finding.file.trim() : '';
  const summary = typeof finding?.summary === 'string' ? finding.summary.trim() : '';
  if (!file || !summary) return null;
  const lineNum = finding?.line == null ? null : Number(finding.line);
  return { file, line: Number.isFinite(lineNum) ? lineNum : null, summary };
}

export function findingKey(file, line, summary) {
  const f = normalizeFindingIdentity({ file, line, summary });
  const s = `${f?.file || ''}:${f?.line == null ? '' : f.line}:${f?.summary || ''}`;
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

// A malformed entry's raw `file` is the only lead anyone has for repairing it, and it must
// survive as a single readable line: it is rendered into the FINDINGS_OPEN halt message and into
// the fix brief. Collapse whitespace (a newline would forge an extra bullet in either surface) and
// cap the length, so an arbitrary sidecar string can neither hide the real text nor restructure
// the output.
export function malformedFindingPathText(value) {
  if (typeof value !== 'string') return '';
  const flat = value.replace(/[\s\0-]+/g, ' ').trim();
  return flat.length > 120 ? `${flat.slice(0, 117)}...` : flat;
}

// The ONE malformed-entry shape, shared by the reader (findingWithCanonicalKey) and the writer
// (buildFindingsRecord) so a malformed path cannot survive one and be erased by the other. It
// must be IDEMPOTENT, because findingsGate (done-worktree-lib.mjs) re-canonicalizes an
// ALREADY-parsed record — reading only `file` meant the second pass saw an entry carrying
// `malformedFile` instead, and dropped the path again, so the real sequence (parse, then gate)
// still halted with nothing to act on.
// `malformedFile` is the RAW trimmed path (what a filesystem lookup must use); `malformedNote`
// carries its DISPLAY form.
export function malformedFindingEntry(rawFinding, index) {
  const claimed =
    typeof rawFinding?.malformedFile === 'string'
      ? rawFinding.malformedFile
      : typeof rawFinding?.file === 'string'
        ? rawFinding.file
        : '';
  const malformedFile = claimed.trim();
  const shown = malformedFindingPathText(malformedFile);
  return {
    index,
    malformedFile,
    malformedNote: `expected non-empty file and summary${shown ? ` (file: ${shown})` : ''}`,
  };
}

// Exported (unlike its done-worktree-lib.mjs past) so findingsGate there — which stays behind
// because it emits a SEAM-coded halt — can still canonicalize each raw sidecar entry the same
// way parseFindingsRecord does, without a second hand-rolled copy of this shape.
export function findingWithCanonicalKey(rawFinding, index) {
  const identity = normalizeFindingIdentity(rawFinding);
  if (!identity) {
    // Keep the raw path: every sidecar read comes through HERE first, so dropping `file` on the
    // floor here would mean `{file:'scripts/<name>.mjs', summary:' '}` reaches the fix worker as a
    // synthetic '(malformed finding)' with nothing to inspect, land still blocked. The gate's own
    // halt message was equally pathless. One owner for the malformed shape now.
    const { malformedFile, malformedNote } = malformedFindingEntry(rawFinding, index);
    return {
      malformedIndex: index,
      malformedFile,
      malformedReason: `malformed finding entry at index ${index}: ${malformedNote}`,
    };
  }
  const key =
    typeof rawFinding.key === 'string' && rawFinding.key.trim()
      ? rawFinding.key
      : findingKey(identity.file, identity.line, identity.summary);
  return { ...rawFinding, ...identity, key };
}

// plan 2864: the ONE coercion for the `rounds` counter, shared by the builder (which stamps it)
// and the parser (which reads it back), so the writer and the reader can never disagree about
// what a legal value is. The counter's domain is the POSITIVE integers — round 1 is the initial
// review, and there is no round 0 or -2 — so a non-integer, a float, or a zero/negative from a
// corrupt or hand-edited sidecar all fall back to 1 rather than being trusted. Never throws: a bad
// value here must not wedge the FINDINGS_OPEN gate reader over an advisory field.
// isSafeInteger, not isInteger: past 2^53 a JS integer stops being incrementable — `n + 1 === n` —
// so a sidecar carrying 1e300 would be a counter frozen forever below the cap. Out of the safe
// range is corrupt input, not a very long review.
export function normalizeRounds(rounds) {
  return Number.isSafeInteger(rounds) && rounds >= 1 ? rounds : 1;
}

function oneLine(value, fallback) {
  const text = String(value || '')
    .trim()
    .replace(/\s*[\r\n]+\s*/g, ' ');
  return text || fallback;
}

export function normalizeFindingTags(finding) {
  const preExisting = typeof finding?.preExisting === 'boolean' ? finding.preExisting : false;
  const blocksLand = typeof finding?.blocksLand === 'boolean' ? finding.blocksLand : true;
  return {
    preExisting,
    preExistingWhy: oneLine(
      finding?.preExistingWhy,
      'untagged finding; safe legacy default is preExisting=false',
    ),
    blocksLand,
    blocksLandWhy: oneLine(
      finding?.blocksLandWhy,
      'untagged finding; safe legacy default is blocksLand=true',
    ),
  };
}

export function hasPlanDecision(finding) {
  const decision = finding?.planDecision;
  return ['planId', 'section', 'quote'].every(
    (field) => typeof decision?.[field] === 'string' && decision[field].trim() !== '',
  );
}

export function isMustFixFinding(finding) {
  if (hasPlanDecision(finding)) return false;
  const verdict = finding?.verdict;
  // plan 3623 item 2: ONE partition, not two — a REFUTED/PLAUSIBLE judgment is itself the "this
  // is advisory" signal (settled, regardless of tags). Collapsing the old two-list shape means a
  // verdict added to ONE list can no longer silently miss the other and reach the tag branch
  // unadvisedly.
  const advisoryVerdict = verdict === 'PLAUSIBLE' || verdict === 'REFUTED';
  if (advisoryVerdict) return false;
  // Any other verdict (absent, unknown, or UNVERIFIED) fails closed: the tag axis fails closed
  // too, not just the verdict axis. An UNVERIFIED verdict means the machinery never established
  // this finding is advisory — and its tags are not trustworthy either, because the path
  // Luna-REFUTED (advisory tags) -> Sol-failed -> classifyRound2 UNVERIFIED leaves those tags in
  // place with no adjudicator ever having confirmed them. Only the verifier schema's settled
  // outcomes (CONFIRMED) reach the tag axis at all.
  if (verdict !== 'CONFIRMED') return true;
  // verdict === 'CONFIRMED': only its own tags can clear this axis.
  const { preExisting, blocksLand } = normalizeFindingTags(finding);
  return blocksLand && !preExisting;
}

export function deferredByTagDisposition(finding) {
  const tags = normalizeFindingTags(finding);
  let reason =
    `preExisting=${tags.preExisting}: ${tags.preExistingWhy}; ` +
    `blocksLand=${tags.blocksLand}: ${tags.blocksLandWhy}`;
  if (tags.preExisting && finding?.verdict === 'CONFIRMED' && finding?.kind === 'correctness')
    reason +=
      '. Pre-existing correctness defects still require infra-debt or --plan --observed routing.';
  return {
    type: 'deferred-by-tag',
    preExisting: tags.preExisting,
    blocksLand: tags.blocksLand,
    reason,
  };
}

/** The finder angles that look for tidying or test cost, never for wrong behaviour. */
export const TIDYING_ANGLES = new Set([
  'reuse',
  'simplification',
  'efficiency',
  'altitude',
  'conventions',
  'test-cost',
]);
/** The finder labels that may get no debt-ledger line, and the word each goes by. */
export const KINDS_WITHOUT_A_LINE = new Map([
  ['cleanup', 'tidying'],
  ['test-cost', 'test cost'],
]);

/**
 * 'tidying' or 'test cost' when a leftover gets no debt-ledger line, else null (plan 9443). The
 * label `kind` only names the finder, so wrong behaviour is read from the tags: `blocksLand` (a
 * missing tag counts as true), or a joined copy from a finder that looks for wrong behaviour. A
 * must-fix finding is no leftover: null, whatever its tags say.
 */
export function kindWithoutLedgerLine(finding) {
  const kind = KINDS_WITHOUT_A_LINE.get(finding?.kind) ?? null;
  if (!kind || isMustFixFinding(finding) || normalizeFindingTags(finding).blocksLand) return null;
  return (finding.copies ?? []).every((copy) => TIDYING_ANGLES.has(copy?.angle)) ? kind : null;
}

// plan 5742 S9: an advisory finding (not must-fix) with no disposition yet gets the
// `deferred-by-tag` disposition at write time. Moved here from record-review.mjs so the runner,
// record-review and the review-record store share ONE copy. Pure (returns a new record).
export function autoDispositionAdvisoryFindings(record) {
  return {
    ...record,
    findings: record.findings.map((finding) =>
      isMustFixFinding(finding) || finding.disposition
        ? finding
        : { ...finding, disposition: deferredByTagDisposition(finding) },
    ),
  };
}

// Pure: how the land gate views ONE finding — 'ok' (dispositioned, plan exists) | 'open'
// (undispositioned or malformed — e.g. wontfix w/o reason) | 'dangling' (a 'plan' disposition
// naming a plan that does not exist). The ONE classifier findingsGate (done-worktree-lib.mjs) and
// record-review's "still open" count share, so the disposition-time and land-time views can never
// drift. planExists defaults to fail-closed.
export function classifyFinding(finding, planExists = () => false) {
  const d = normalizeDisposition(finding?.disposition);
  if (!d) return 'open';
  if (d.type === 'deferred-by-tag' && isMustFixFinding(finding)) return 'open';
  if (d.type === 'plan' && !planExists(d.planId)) return 'dangling';
  return 'ok';
}

// Pure: would this ONE finding, on its own, block a land? The single predicate shared by
// findingsGate (done-worktree-lib.mjs) and record-review's "still open" count.
// `finding` may be a raw sidecar entry (parseFindingsRecord already runs every finding through
// findingWithCanonicalKey, so a malformed entry reaches here carrying `malformedIndex`).
//   malformed        -> always blocks (it cannot be dispositioned at all).
//   classifyFinding 'ok'       -> never blocks.
//   classifyFinding 'dangling' -> blocks at ANY severity (plan 3623 item 4): a disposition naming
//                                  a plan that does not exist is a referential-integrity break, not
//                                  a severity question — routing-to-a-plan is exactly how an
//                                  advisory finding is supposed to be PRESERVED rather than dropped.
//   classifyFinding 'open'     -> blocks only when the finding is must-fix; an undispositioned
//                                  ADVISORY finding is precisely the case plan 3545 charters as
//                                  non-blocking.
// Exported (unlike its done-worktree-lib.mjs past) so findingsGate there — which classifies a
// finding ONCE via this same step rather than twice — can still reuse it.
export function classifyAndBlocks(finding, planExists) {
  if (finding && typeof finding === 'object' && 'malformedIndex' in finding)
    return { cls: null, blocks: true };
  const cls = classifyFinding(finding, planExists);
  if (cls === 'ok') return { cls, blocks: false };
  if (cls === 'dangling') return { cls, blocks: true };
  return { cls, blocks: isMustFixFinding(finding) };
}

export function findingBlocksLand(finding, planExists = () => false) {
  return classifyAndBlocks(finding, planExists).blocks;
}

// Coerce a disposition to the canonical shape or null. Accepts {type:'plan',planId},
// {type:'fixed'}, {type:'wontfix',reason}, {type:'deferred-by-tag',...}. Anything else → null.
export function normalizeDisposition(d) {
  if (!d || typeof d !== 'object' || !VALID_DISPOSITION_TYPES.has(d.type)) return null;
  if (d.type === 'plan') {
    const planId = String(d.planId || '').trim();
    if (!planId) return null;
    // plan 2942: an optional OBSERVED-evidence pointer rides INSIDE the disposition object, never
    // as a sibling field on the finding — buildFindingsRecord rebuilds each finding with a fixed
    // field set and would silently drop a sibling. `planId` stays a BARE id so planExistsAdvisory
    // / findingsGate keep matching it as a plan-tree filename prefix; the pointer is deliberately
    // advisory only — nothing gates on it.
    // The type guard belongs HERE, in the shared normalizer, not only in the batch parser — this
    // is the seam every reader passes through (the CLI, the carry-forward, classifyFinding, a
    // hand-edited or corrupt sidecar). `String(d.observed)` turned `123` into the truthy pointer
    // `"123"` and `{}` into `"[object Object]"`, either of which SUPPRESSES the evidence-floor
    // warning. A non-string is DROPPED rather than thrown on: normalize is used by the land gate,
    // so it must degrade to "no pointer" (which warns) instead of refusing a land.
    const observed = typeof d.observed === 'string' ? d.observed.trim() : '';
    return observed ? { type: 'plan', planId, observed } : { type: 'plan', planId };
  }
  if (d.type === 'wontfix') {
    const reason = String(d.reason || '').trim();
    return reason ? { type: 'wontfix', reason } : null; // reason is mandatory
  }
  if (d.type === 'deferred-by-tag') {
    const reason = oneLine(d.reason, '');
    if (!reason || typeof d.preExisting !== 'boolean' || typeof d.blocksLand !== 'boolean')
      return null;
    return {
      type: 'deferred-by-tag',
      preExisting: d.preExisting,
      blocksLand: d.blocksLand,
      reason,
    };
  }
  return { type: 'fixed' };
}

// Pure: does this answer leave the finding on a debt list? True for a wontfix whose reason names
// one (`infra-debt.md …`), the pointer form docs/coord/review.md § Disposition policy prescribes.
export function pointsAtDebtList(disposition) {
  return disposition?.type === 'wontfix' && /\b[a-z]+-debt\b/i.test(disposition.reason ?? '');
}

// Parse + shallow-validate a findings-record sidecar's JSON. Returns the record, or null when
// unparseable / shape-invalid. Callers gate only when a record EXISTS, so a corrupt record reads
// as "absent" (fail-open against a wedge) — but record-review writes it, so in practice it is
// always well-formed; the null path is the defensive floor.
export function parseFindingsRecord(text) {
  if (!text) return null;
  let r;
  try {
    r = JSON.parse(text);
  } catch {
    return null;
  }
  if (!r || typeof r !== 'object' || !Array.isArray(r.findings)) return null;
  // plan 2864: `rounds` normalized HERE (not left to callers) so every reader of a parsed record —
  // record-review's re-record seam, the disposition subcommand, the FINDINGS_OPEN gate — sees the
  // same value without re-deriving it. Absent (a legacy sidecar that predates this field),
  // non-integer, or outside the counter's positive domain (corrupt/hand-edited) all fall back to
  // 1 via the shared normalizeRounds, same tolerance as the rest of this parse's fields — never a
  // throw; this parse is CLOSED on shape (findings must be an array) but OPEN on this one
  // advisory field.
  return {
    ...r,
    rounds: normalizeRounds(r.rounds),
    findings: r.findings.map(findingWithCanonicalKey),
  };
}

// Pure: does a `git ls-tree -r --name-only … docs/superpowers/plans/` listing contain a plan file
// whose basename starts with `<id>-`? The ONE plan-existence matcher shared by record-review.mjs's
// advisory probe and done-worktree.mjs's authoritative land check, so the disposition-time and
// land-time checks can never disagree.
export function planIdInTree(lsTreeOutput, id) {
  const idStr = String(id || '')
    .trim()
    .toLowerCase();
  if (!idStr) return false;
  return String(lsTreeOutput || '')
    .split('\n')
    .some(
      (p) =>
        p.trim() &&
        p
          .split('/')
          .pop()
          .toLowerCase()
          .startsWith(idStr + '-'),
    );
}
