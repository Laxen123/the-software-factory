// The classifier is called only at publication time; this cycle has no top-level reads.
import { frozenProjectionFilter } from './plan-store-paths.mjs';
import { formatTree } from './format-transform.mjs';
import { sleepSync } from './sync-sleep.mjs';
import { GIT_MAXBUFFER, GIT_NONINTERACTIVE_ENV } from './child-env.mjs';
// scripts/coord/coord-git.mjs
// Shared git machinery for the coordination-file tools (board.mjs, index.mjs, …).
// Since plan 5400 a coord write is published in OBJECT space by publishToRef /
// publishToMaster: the origin tip is read into a private index, the changed blobs
// are staged there, `commit-tree` makes the commit and a lease push
// (`--force-with-lease=<ref>:<tip>`) lands it, re-built on the new tip when a
// sibling got there first. No local commit, no pathspec commit, no rollback.
// coordWrite is the coord-doc form: its `mutate(reader)` returns content for the
// tip it is about to land on and never touches a working tree, an index or a lock.
// Git runs with HUSKY=0 throughout; the coord docs are in .prettierignore
// (plan-206 Task 1).

import { execFileSync, spawnSync } from 'node:child_process';
import { installCoordRerouteOnce } from './ensure-coord-reroute.mjs';
import { resolveCommonDirPath } from './lock-path.mjs';
import { childEnv, gitRepoIsolatedEnv, GIT_REPO_SELECTOR_VARS } from './child-env.mjs';
// plan 4237 T2: re-exported so a MAIN poller importing its git wrappers from here gets the
// lock-free read env from the same module.
export { LOCK_FREE_READ_ENV } from './child-env.mjs';
// coord-git reads the cone and authority keys directly; unrelated config fields never
// make a publish fail normalization (see coordConeExcludes and assertPlanProjection).
// plan 4087 T2 (S3): derivedReadTimeoutMs (below) reuses T0's percentile fold rather than
// re-parsing the journal a second way. A safe import cycle: coord-op-stats.mjs imports `coordOpJournalPath` from THIS module, but only inside a
// function body (its `main()`), and `computeCoordOpStats`/`parseJournalText`/
// `listArchiveJournalPaths` are hoisted function declarations used only inside
// `readCoordOpJournalForStats`/`derivedReadTimeoutMs`'s own function bodies below — no top-level
// call on either side, so ESM's live bindings resolve it without a TDZ hazard.
// plan 4087 round-4 review: `readCoordOpJournalForStats` used to grow its archive window by
// re-calling coord-op-stats.mjs's `collectJournalEntries` with an ever-larger `maxArchives`, which
// re-reads every archive already in the window again from disk on every growth step. It now reads
// each archive's raw text itself (via `parseJournalText`, imported here instead), exactly once —
// `collectJournalEntries` is no longer used by this file at all.
import {
  computeCoordOpStats,
  parseJournalText,
  listArchiveJournalPaths,
} from './coord-op-stats.mjs';
import {
  copyFileSync,
  renameSync,
  lstatSync,
  existsSync,
  rmSync,
  statSync,
  fstatSync,
  openSync,
  closeSync,
  readFileSync,
  writeFileSync,
  appendFileSync,
  unlinkSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  mkdtempSync,
  linkSync,
} from 'node:fs';
import { isAbsolute, resolve, join, dirname, basename, relative, sep } from 'node:path';
import { hostname, tmpdir } from 'node:os';
// plan 2948: the OS process-identity probe plan 2738 already owns (worktree-lock.mjs's
// `processStartToken`) and the `/proc/<pid>/stat` reader it in turn reuses from kill-tree.
// Deliberately imported rather than re-rolled — this repo keeps ONE convention for each, and a
// second copy is precisely the drift `excl-lock` / `atomic-write` were extracted to stop.
// Acyclic: worktree-lock imports lock-path / kill-tree / excl-lock, never coord-git.
import { processStartToken } from './worktree-lock.mjs';
// plan 4087 T1: killProcessTree is the SAME tree-reap primitive spawnWithTreeKill's exit handler
// uses — never a second copy (kill-tree.mjs's own file header names this exact drift class).
import { procStatFields, killProcessTree, isPidAlive } from './kill-tree.mjs';
import { tryCreateExclusive, readExclusive, releaseOwned } from './excl-lock.mjs';
import { landSyncTimeout } from './land/deadline.mjs';

// Matches git's various "the index is locked by another process" messages.
// Deliberately does NOT match a bare "File exists" — git's lock message is
// "Unable to create '…/index.lock': File exists.", already covered by the
// `\.lock` alternatives; a standalone "File exists" could be an unrelated
// Windows filesystem error we must NOT mistake for lock contention.
export const LOCK_RX =
  /index\.lock|Unable to create '.*\.lock'|another git process|Another git process seems to be running/i;

// ── plan 960/980: transient index-WRITE failure (distinct from .lock CONTENTION) ──────────
// `git commit`/`git mv`/`git add` can complete their repository update (commit object + ref move,
// or the working-tree rename) and THEN fail to write `.git/index` with
//   "fatal: repository has been updated, but unable to write new index file."
// On this Windows host a brief antivirus / file-lock on `.git/index` makes the final
// `index.lock`→`index` rename fail transiently. This is NOT lock CONTENTION (git acquired the lock
// fine and DID the work; only the final write failed), so `gitWithLockRetry` retries it on the SAME
// backoff as a lock collision — a brief AV lock clears in ms, and the retry then either succeeds (an
// idempotent op) or surfaces an "already done" signal the call site tolerates (isNothingToCommit for
// the commit, isMvBadSource for the mv). plan 960 first added this for done-worktree's PRIVATE gitMain;
// plan 980 lifts the three classifiers to this single coord-git definition so EVERY coord script that
// routes through gitWithLockRetry inherits the same self-healing (and
// done-worktree-lib.mjs now re-exports them rather than carrying a duplicate). Kept NARROW to git's
// exact wording so an unrelated FS "unable to write" (a genuinely full disk) is not mistaken for
// transient contention and retried — and even then it exhausts to the same clean error, never silent
// data loss.
export function isTransientIndexWrite(msg) {
  return /unable to write new index file/i.test(String(msg || ''));
}

// `git commit` half-land tolerance (plan 960/980). When a commit hits the transient index-write
// above, git has ALREADY created the commit object + moved HEAD ("repository has been updated, but …")
// — only the index write failed. gitWithLockRetry's retried `git commit -- <pathspec>` then finds the
// staged changes already consumed and reports "nothing to commit". That is NOT a real error: the
// commit landed (locally; it was never pushed — the throw unwound before the push). The commit call
// site treats this — AFTER confirming the intended commit is genuinely at HEAD (commitSubjectAtHead)
// — as success and proceeds to push the locally-created commit. Matched on git's exact wordings only.
export function isNothingToCommit(msg) {
  return /nothing to commit|no changes added to commit/i.test(String(msg || ''));
}

// `git mv` half-move tolerance (plan 960/980). The analogue for `git mv from to`: git renames the
// working-tree file (from→to on disk) and THEN fails the index write with the transient above.
// gitWithLockRetry's retried `git mv from to` then dies "fatal: bad source, source=…" because `from`
// is already gone from disk. The mv call site tolerates this ONLY when the move demonstrably already
// happened (`from` absent, `to` present) — the subsequent pathspec commit re-derives the rename from
// the on-disk state, so the lost index update is recovered. A "bad source" with `from` still present
// is a genuine error and surfaces.
export function isMvBadSource(msg) {
  return /bad source/i.test(String(msg || ''));
}

// ── plan 983: transient ref-lock-during-commit race (`cannot lock ref 'HEAD'`) ──────────────
// On the shared `.git` main checkout (~5–7 parallel sessions), a SIBLING session's coord commit can
// move local HEAD between our `git commit`'s HEAD-read and its own ref-write, so git aborts with a
// compare-and-swap mismatch:
//   "fatal: cannot lock ref 'HEAD': is at <new>… but expected <old>…"
// This is the ref-write analogue of `index.lock` CONTENTION: git did NOT move HEAD (the ref CAS
// failed) and did NOT consume the staged content, so the commit did not land — a plain retry, which
// re-reads the now-current HEAD as the parent, succeeds. Matched NARROWLY to the CAS-mismatch wording
// ("is at … but expected …") so a STALE `HEAD.lock` left by a crashed process ("…Unable to create
// '.git/HEAD.lock': File exists", which does NOT self-clear on retry) is NOT mistaken for this
// transient — it routes through LOCK_RX (whose `.lock` alternative matches it) or exhausts to a clean
// error. From the 2026-06-22 plan-977 land: the close-out commit died on exactly this race
// mid-teardown, leaving the merge on master but the worktree un-torn-down. NOTE on idempotence: a
// retried commit re-commits the pathspec's CURRENT working-tree content on the new HEAD. For the
// common mover (board.mjs, which touches board.md, not the committer's pathspec) the retried commit is
// correct; in the rare case the sibling touched our exact pathspec, the existing pre-push
// regenerate-and-diff lint (INDEX) and non-ff push guard reject a stale retry — never a silent land.
export function isRefLockRace(msg) {
  // No trailing space after "but expected" — git appends the sha, but a wrapped/truncated surface
  // that drops it still reads as the CAS-mismatch and should retry, not surface as a hard error.
  return /cannot lock ref .*: is at .* but expected/i.test(String(msg || ''));
}

// ── plan 2471: transient ref-UPDATE race during `git fetch` (distinct git surface from the
// commit-time isRefLockRace above) ──────────────────────────────────────────────────────────
// A sibling session advancing `origin/master` between our `fetch`'s read of the current
// remote-tracking ref and its own write of the updated value makes git abort ONE of the
// updated refs (fetch can still succeed for other refs in the same invocation) with:
//   error: fetching ref refs/remotes/origin/master failed: incorrect old value provided
// This is the fetch-side analogue of isRefLockRace's commit-side CAS mismatch — contention on
// the shared `.git`, not corruption — and self-heals on a plain re-fetch (the now-current
// remote-tracking ref becomes the retry's "old value"). Observed live 2026-07-25 crashing
// land-lib.mjs's `run()` at a bare, unretried `git fetch` (plan 2471). Matched narrowly to
// this exact wording so an unrelated fetch failure (network, auth, unknown ref) is never
// mistaken for the transient and retried.
export function isRefUpdateRace(msg) {
  return /fetching ref .* failed: incorrect old value provided/i.test(String(msg || ''));
}

// The residue sweeps (sweep-stray-stashes.mjs, sweep-acquire-residue.mjs) share ONE exit
// contract, and it lives here because heal-main.mjs delegates to BOTH and has to read it:
// 0 = nothing to surface, this code = residue was SURFACED for a human to inspect (never
// auto-dropped), any other non-zero = the tool itself broke. A caller that treats the
// surfaced code as a failure turns an advisory into a false "needs the operator".
export const SWEEP_SURFACED_EXIT = 3;

// Flatten an execFileSync error's channels into one searchable string for the classifiers above
// (git writes its fatal message to stderr, but message/stdout are included for robustness).
export function errText(e) {
  return `${e?.stdout || ''}${e?.stderr || ''}${e?.message || ''}`;
}

// The OPERATOR-facing companion to errText (plan 3205): the same channels flattened to ONE short
// line, for a warning or refusal that must NAME why a git step failed without pasting git's whole
// multi-line diagnostic into a gate's summary. errText stays the matching surface (the classifiers
// above grep it and must keep seeing everything); this is the printing surface. Lives here, beside
// errText, because three separate tools needed the identical "first meaningful line, truncated"
// formatting the moment they stopped swallowing their fetch failures — and three copies of an
// error-formatting rule is exactly the drift errText itself was extracted to stop.
export function errSummary(e, { max = 200 } = {}) {
  const first =
    errText(e)
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean) || 'unknown error';
  return first.length > max ? `${first.slice(0, max - 1)}…` : first;
}

// A `--force-with-lease` compare-and-swap rejection ("stale info"): the remote ref moved
// between the caller's read and its push — CONTENTION (re-read and re-judge), never an
// infra failure. Shared by every `--force-with-lease` writer (the coordWrite publish loop below;
// stake-drain-marker was one until plan 5741 deleted it) so a future git rewording is fixed in
// exactly one place.
// (The claim and spec-sweep-lock leases no longer force-push: ref-lease.mjs, plan 5741.)
export function isStaleInfo(e) {
  return /stale info/i.test(errText(e));
}

// Read the commit object a REMOTE ref points at: { sha, body } | null when unheld.
// The four-step plumbing (ls-remote for the sha → fetch to bring the object local →
// cat-file commit → body after the first blank line) is the shared read half of every
// reserve-by-push lock (ref-lease.mjs's claim readHolder and its ref-generic readRefTip,
// which the spec-sweep lock reads through — plans 1915, 5741). Tolerates the ref VANISHING
// between the ls-remote and the fetch (the holder released in that window): re-checks and returns
// null instead of surfacing a raw fetch error for a ref that is genuinely unheld now.
export function readRemoteRefCommit(mainDir, ref) {
  const env = { HUSKY: '0' }; // plan 2604: gitRaw's spawnEnv supplies+scrubs process.env
  const ls = git(mainDir, ['ls-remote', 'origin', ref]).trim();
  if (!ls) return null;
  const sha = ls.split('\t')[0];
  try {
    git(mainDir, ['fetch', '--quiet', 'origin', ref], { env });
    const raw = git(mainDir, ['cat-file', 'commit', sha]);
    const i = raw.indexOf('\n\n');
    return { sha, body: i === -1 ? '' : raw.slice(i + 2) };
  } catch (e) {
    if (!git(mainDir, ['ls-remote', 'origin', ref]).trim()) return null; // released mid-read
    throw e;
  }
}

// ── plan 1771: NUL-fill corruption of shared .git metadata (config / remote-tracking refs) ──
// Three incidents in one week (2026-07-07/09/13): a `.git` metadata text file becomes
// NUL-filled (the crash zero-fill class), and every session on the clone dies with one of
// exactly two confusing wordings — `fatal: bad config line 1` (corrupt `.git/config`; kills
// ALL git commands) or `did not send all necessary objects` (a NUL-filled remote-tracking
// ref poisoning fetch/pull — two steps removed from the cause). Matched NARROWLY to those
// two observed wordings so an unrelated failure is never blamed on corruption. Neither
// condition EVER self-heals by retrying, so gitWithLockRetry also short-circuits on it.
export function isMetadataCorruption(msg) {
  return /bad config line|did not send all necessary objects/i.test(String(msg || ''));
}

// The pointer appended wherever the corruption is recognised — appended, never a
// replacement: callers classify on the original error object's stdout/stderr/message
// channels (isNonFastForward etc.), which must survive intact.
export const METADATA_HEAL_HINT =
  '\n[coord-git] this matches a known NUL-fill corruption class of shared .git metadata — ' +
  "run this project's git-metadata-heal tool (`--detect`, then `--repair`) to heal the safe subset.";

// Annotate-and-return: appends the heal pointer to the error's message when the failure
// matches the corruption class (idempotent — a retry loop may pass the same error twice).
export function annotateMetadataCorruption(e) {
  if (isMetadataCorruption(errText(e)) && !String(e?.message || '').includes('git-metadata-heal'))
    e.message += METADATA_HEAL_HINT;
  return e;
}

export function parseArgs(argv) {
  const cmd = argv[0];
  const positionals = [];
  const flags = {};
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) flags[a.slice(2)] = argv[++i];
    else positionals.push(a);
  }
  return { cmd, positionals, flags };
}

// plan 1769: the ONE shared value-aware flag parser, alongside (NOT replacing) the subcommand
// parseArgs above. Extracted to the ADOPTED module scripts/coord/parse-flags.mjs by plan 1777 (its
// header carries the full semantics + the import rule: adopted files import it from there,
// vetapp-only files may keep importing it from here) and re-exported so every pre-1777
// importer of this module is unchanged.
export { parseFlags, assertOneOf } from './parse-flags.mjs';

export { GIT_MAXBUFFER, GIT_NONINTERACTIVE_ENV } from './child-env.mjs';

// ── plan 1863: the ONE stash-list read + parser every coordination script shares ──────────────
// `git stash list` is read tab-delimited (`%gd<TAB>%gs` — ref, subject) so a consumer can match
// a stash's SUBJECT exactly instead of regexing git's default `%gd: %gs` oneline rendering
// (the substring test over that rendering is how assertLandable's orphan-autostash guard
// false-positived on a park NAME that merely mentioned the word). Both the format literal and
// the parser live here — land-lib.mjs (pre-land guard) and sweep-stray-stashes.mjs (stray-WIP
// sweep) import them, so the two can never drift apart.
export const STASH_LIST_ARGS = Object.freeze(['stash', 'list', '--format=%gd%x09%gs']);

// Parse `git stash list --format=%gd%x09%gs` (ref<TAB>subject) into { ref, subject } objects.
export function parseStashList(raw) {
  return raw
    .split('\n')
    .map((l) => l.replace(/\r$/, ''))
    .filter(Boolean)
    .map((line) => {
      const tab = line.indexOf('\t');
      if (tab === -1) return { ref: line.trim(), subject: '' };
      return { ref: line.slice(0, tab).trim(), subject: line.slice(tab + 1).trim() };
    });
}

// ── plan 1455: fallback committer identity for an identity-less host ──────────────────────────
// Every coordWrite-routed commit (plan claim, done-worktree land, record-review, record-wiki)
// runs `git commit` through git() below, and git derives the author/committer from the AMBIENT
// git identity (`user.name`/`user.email`, local OR global config). On the operator's machine and
// the orchestrate Opus workers that identity always exists, but an identity-less host — a fresh
// container running `orchestrate`, a newly-provisioned contributor machine before its first
// `git config --global user.email`, another CI provider — hits `fatal: empty ident name` on ANY
// coord commit. Plan 1451 patched this in the since-retired ci.yml (a global identity step) for
// the one CI env; this is the STRUCTURAL fix in the canonical script every sibling repo inherits.
// The identity is the same github-actions[bot] pair the retired ci.yml used (plan 1451 review [6]: one
// canonical CI identity, not a second invented bot) — these coord commits are ephemeral bookkeeping
// on a host that has declined to configure authorship, so the cosmetic value is immaterial; what
// matters is that the commit SUCCEEDS instead of fatalling.
export const COORD_FALLBACK_IDENTITY = Object.freeze({
  GIT_AUTHOR_NAME: 'github-actions[bot]',
  GIT_AUTHOR_EMAIL: '41898282+github-actions[bot]@users.noreply.github.com',
  GIT_COMMITTER_NAME: 'github-actions[bot]',
  GIT_COMMITTER_EMAIL: '41898282+github-actions[bot]@users.noreply.github.com',
});

// plan 4087 T5 review fix (keys gheyjr/1qx8goa/y2bcmu): gitRepoIsolatedEnv()'s own contract
// (child-env.mjs) is that its `settings` argument is a LITERAL CONSTANT written at the call
// site, never inherited environment — every OTHER caller in this repo honours that (a bare
// call, or one passed a hand-written object like GIT_NONINTERACTIVE_ENV). gitRaw below was the
// one place that contract was broken: it handed gitRepoIsolatedEnv the CALLER's whole opts.env,
// which most callers build as `{ ...process.env, HUSKY: '0' }` (move-plan.mjs, stamp-lib.mjs,
// drain-run.mjs, coord-edit.mjs, and most other callers of this seam — verified by grepping
// `...process.env` under scripts/ during this fix) — an ambient GIT_DIR/GIT_WORK_TREE/
// GIT_COMMON_DIR/GIT_INDEX_FILE copied along in that spread rides on TOP of
// gitRepoIsolatedEnv's own base-strip and reintroduces exactly the variable the strip removed.
//
// This strips a repo-selector key from the caller's env layer ONLY when its value is IDENTICAL
// to the CURRENT process.env value for that same key — the signature of "this was copied from
// process.env", not deliberately set. A caller with a genuinely different value (drain-status.mjs
// builds `{ GIT_INDEX_FILE: <fresh scratch path>, HUSKY: '0' }` as a literal object to redirect
// git's index work off the caller's real one — the ONE deliberate repo-selector override found by
// that same grep) keeps it, because a freshly-generated temp path can never equal whatever (if
// anything) process.env.GIT_INDEX_FILE already holds. This cannot be fooled by an omitted key
// (undefined !== a set ambient value) or an absent ambient var (undefined !== a caller-set value).
//
// plan 4087 round-2 review (finding: env scrub misses lowercase/mixed-case keys on Windows): the
// exact-uppercase name match above (`name in out`) is right on POSIX, where `Git_Dir` and
// `GIT_DIR` are two genuinely distinct variables, but wrong on win32, where environment variable
// NAMES are case-insensitive at the OS level — a caller's layer spreading an ambient var under a
// different case (`Git_Dir`, `git_dir`, …) still reaches the spawned git child as `GIT_DIR` once
// merged into the process env block, so the strip must match case-insensitively there too, or the
// inherited selector rides through untouched. `platform` is an injected PARAMETER (per this
// repo's platform-as-parameter test rule), defaulting to the real `process.platform`, so a test
// can exercise the win32 branch without running on Windows.
const GIT_REPO_SELECTOR_VARS_LOWER = new Set(GIT_REPO_SELECTOR_VARS.map((n) => n.toLowerCase()));
export function stripInheritedRepoSelectors(layer, { platform = process.platform } = {}) {
  const out = { ...layer };
  if (platform !== 'win32') {
    for (const name of GIT_REPO_SELECTOR_VARS) {
      if (name in out && out[name] === process.env[name]) delete out[name];
    }
    return out;
  }
  // win32: match case-insensitively on both sides — the caller's key (any case) against the
  // canonical selector names, and the ambient lookup (any case process.env happens to carry the
  // var under) against that same key. Built once per call; process.env is small (tens of
  // entries), so this costs nothing on the hot coord git path.
  const ambientLower = new Map();
  for (const k of Object.keys(process.env)) ambientLower.set(k.toLowerCase(), process.env[k]);
  for (const key of Object.keys(out)) {
    const lower = key.toLowerCase();
    if (!GIT_REPO_SELECTOR_VARS_LOWER.has(lower)) continue;
    if (out[key] === ambientLower.get(lower)) delete out[key];
  }
  return out;
}

// The low-level git runner — behaviour-identical to the pre-1455 git(): spawn `git -C <dir>` with
// the caller's opts, forcing GIT_NONINTERACTIVE_ENV last. git() wraps this with the identity probe;
// probeIdentityFallbackEnv itself calls gitRaw (NOT git) so the probe can never recurse.
function gitRaw(mainDir, args, opts = {}) {
  const { env, ...rest } = opts;
  // GIT_NONINTERACTIVE_ENV is passed LAST so the suppression is forced regardless of any ambient
  // or caller-supplied value, while a caller's other env (e.g. HUSKY=0) is preserved.
  // plan 2604: composed by spawnEnv, which merges the layers over process.env and scrubs the
  // RESULT. Neither a caller's pre-scrubbed object nor a scrub used as a BASE can achieve that —
  // absence loses to presence in a spread, so anything layered on afterwards re-supplies the very
  // var that was removed. See scripts/coord/child-env.mjs for both failed shapes.
  //
  // plan 4087 T5: spawnEnv's own scrub (CHILD_ENV_STRIP) is EMPTY of git vars, so
  // spawnEnv(env, GIT_NONINTERACTIVE_ENV) dropped no GIT_* names at all — an ambient GIT_DIR /
  // GIT_WORK_TREE / GIT_COMMON_DIR (a parent shell's, or one a git HOOK exports into every
  // subprocess) OVERRIDES the `-C mainDir` right above and silently redirects this call, and
  // EVERY coord git spawn goes through this function, at every claim CAS / board write / push.
  // gitRepoIsolatedEnv() strips exactly GIT_REPO_SELECTOR_VARS from `process.env` as the BASE,
  // THEN layers its `settings` argument on top — correct ONLY when that argument is a literal
  // constant, per its own contract (child-env.mjs). The caller's `env` here is NOT that: most
  // callers of this seam build it as `{ ...process.env, HUSKY: '0' }`, so passing it straight
  // into gitRepoIsolatedEnv's settings position re-supplies whatever ambient repo-selector value
  // that spread just copied, defeating the base-strip the same way the plan 2604 base-scrub
  // mistake did (see that paragraph above). plan 4087 T5 review fix: `env` is passed through
  // stripInheritedRepoSelectors() first (defined just above this function), which drops a
  // selector key ONLY when the caller's value is identical to the ambient process.env value for
  // that name — an inherited copy, not a deliberate override — so a caller that genuinely SETS
  // one (drain-status.mjs's `GIT_INDEX_FILE` redirect to a scratch index, a freshly-built literal
  // object, never a process.env spread) still wins, while a merely-inherited ambient one does
  // not survive. Transport/credential vars (GIT_SSH_COMMAND, GIT_HTTP_PROXY, GIT_CONFIG_*) are
  // deliberately left alone — this call must still push/fetch/pull — see GIT_REPO_SELECTOR_VARS'
  // own header for the incident that ruled out the blanket gitIsolatedEnv() strip here.
  // The outer childEnv() below is NOT redundant, and removing it re-opens plan 2604. Read the
  // 2604 paragraph above literally: its guarantee is that CHILD_ENV_STRIP is scrubbed from the
  // RESULT, so a var a CALLER supplies is dropped too — and a strip used as a BASE cannot do
  // that, because the caller's layer re-supplies it. gitRepoIsolatedEnv is exactly such a
  // base-strip, deliberately, because a caller's DELIBERATE repo selector must survive. The two
  // requirements point in opposite directions and are both real, so they COMPOSE rather than
  // replace: strip the selectors BEFORE the caller's layer (ambient loses, deliberate wins),
  // then strip CHILD_ENV_STRIP AFTER it (caller-supplied loses too).
  //
  // Today the outer call is a no-op only because CHILD_ENV_STRIP is currently `[]`. That is a
  // fact about the list's contents, not a property of the composition, and it is exactly why the
  // call stays: the first name added to that list would otherwise leak through a caller-supplied
  // value with nothing failing — the silent shape 2604 was written to end. Verified at plan 4087
  // T5: with a caller passing ALLOW_LANDED_REVERSION, the old spawnEnv shape and this one
  // produce the same child env.
  //
  // This paragraph lives ABOVE the call, not inside its options object, deliberately: T5's
  // enumeration test reads a fixed window around each git-spawn call site to decide whether the
  // spawn is env-guarded, and a comment block wedged between the call and its `env:` key pushes
  // the evidence out of that window — which is how this exact edit first turned the guard test
  // red against code that was already correct. Keep prose out of the options object here, and
  // keep it free of a literal spawn call the scanner would match as if it were code.
  return execFileSync('git', ['-C', mainDir, ...args], {
    encoding: 'utf8',
    maxBuffer: GIT_MAXBUFFER, // plan 844/850: see GIT_MAXBUFFER — large-data lands overflow the 1MB default
    ...rest,
    timeout: landSyncTimeout(rest.timeout), // plan 5397: capped at a land's armed deadline, else unchanged
    env: childEnv(
      gitRepoIsolatedEnv({ ...stripInheritedRepoSelectors(env ?? {}), ...GIT_NONINTERACTIVE_ENV }),
    ),
  });
}

// Cache the probe RESULT per checkout dir, not once globally (plan 1455). `user.name`/`user.email`
// is per-repo config, and a single process legitimately drives several checkouts (the shared MAIN
// and plan worktrees — and, in the test suite, many throwaway temp repos). A truly
// process-global cache would let the FIRST repo probed dictate every later repo's identity handling
// (an identity-ful repo suppressing the fallback for a later identity-less one, or vice-versa). The
// key is the raw dir string: distinct worktrees of one clone share config, so at worst they probe
// once each — never re-probed on every git() call (the "probe once" the spec asked for).
const _identityFallbackCache = new Map();

// Probe the MERGED (local + global) git identity for `dir` ONCE and cache it. Returns the fallback
// identity env when EITHER `user.name` or `user.email` is absent/empty (→ git() injects it), or null
// when both are configured (→ git() makes NO change, preserving the operator's real authorship — the
// spec's explicit requirement not to clobber a configured identity with an unconditional `-c`).
// `git config <key>` exits non-zero when the key is unset, so any throw ⇒ absent ⇒ fallback.
// Exported (plan 1455 review-fix) so the done-worktree spine — whose commits go through its own
// index.lock-retrying gitMain, NOT this module's git() — can inject the SAME identity fallback on
// an identity-less host instead of reimplementing the probe (the 1455 comment claimed to cover
// "done-worktree land" commits but git() was never on that path). Returns the fallback identity env
// when either user.name/user.email is absent (caller spreads it into the commit env), or null when
// both are configured (caller injects nothing, preserving the operator's real authorship).
export function probeIdentityFallbackEnv(dir) {
  if (_identityFallbackCache.has(dir)) return _identityFallbackCache.get(dir);
  let fallback = null;
  try {
    const email = gitRaw(dir, ['config', 'user.email']).trim();
    const name = gitRaw(dir, ['config', 'user.name']).trim();
    if (!email || !name) fallback = { ...COORD_FALLBACK_IDENTITY };
  } catch {
    fallback = { ...COORD_FALLBACK_IDENTITY }; // an unset key makes `git config` exit non-zero
  }
  _identityFallbackCache.set(dir, fallback);
  return fallback;
}

export function git(mainDir, args, opts = {}) {
  // plan 1770: git() is the single seam every coord push routes through (gitRaw is called only here +
  // by the config-read identity probe; publishToRef and gitWithLockRetry both call git()), so
  // it is where the cloud coord-push reroute is installed — only on `push` (fetches MUST keep hitting
  // the proxy). installCoordRerouteOnce owns the once-per-process latch, the inner retry, and the
  // log/catch (shared with done-worktree's up-front call, single source of truth); it is a no-op
  // off-cloud and cheap once latched. See ensure-coord-reroute.mjs for the full mechanism.
  if (args[0] === 'push') installCoordRerouteOnce(mainDir);
  const fallback = probeIdentityFallbackEnv(mainDir);
  // Identity configured → behave EXACTLY as the pre-1455 git() did (no injected env at all).
  if (!fallback) return gitRaw(mainDir, args, opts);
  // Identity absent → inject the fallback identity for this spawn. Precedence (gitRaw spreads
  // process.env first, then this env, then NONINTERACTIVE): process.env < fallback < caller's env,
  // so a caller that genuinely supplies its own GIT_AUTHOR_*/GIT_COMMITTER_* still wins, while a
  // process.env that merely lacks an identity cannot defeat the fallback.
  const { env, ...rest } = opts;
  return gitRaw(mainDir, args, { ...rest, env: { ...fallback, ...env } });
}

// plan 1289: the ONE range-resolution policy for the range-scoped pre-push guards
// (lint-coord-trailer / assert-seed-io-seam / assert-price-gates-single-site).
// Explicit argv ranges (the pre-push hook passes the pushed-delta ranges
// compute-push-diff.mjs resolves; CI passes a single <BASE>..HEAD) are trusted
// verbatim. With no args (a manual invocation), default to origin/master..HEAD —
// or return null (caller SKIPs, fail-open) when origin/master is unresolvable.
// Extracted so the three guards cannot drift on the policy; each had hand-rolled
// its own copy in the first plan-1289 cut. `_git` is a test seam.
export function resolveGuardRanges(repoRoot, argv = process.argv.slice(2), { _git = git } = {}) {
  if (argv.length) return argv; // trust the caller's range(s)
  try {
    _git(repoRoot, ['rev-parse', '--verify', '--quiet', 'origin/master']);
  } catch {
    return null;
  }
  return ['origin/master..HEAD'];
}

// plan 2479 finding 3: cache the resolved index.lock path per `dir`, same pattern as
// `_identityFallbackCache` above — a worktree's `.git` layout is stable FOR A GIVEN LIVE WORKTREE,
// so this is safe to memoize for the process lifetime as long as callers evict on a same-path
// remove+recreate (plan 2481's `invalidateIndexLockPath`, called at every site that does one) —
// without that eviction a worktree can be torn down and re-added at the identical `dir` under a
// DIFFERENT admin dir, and this cache would keep watching the dead one. Every `gitWithLockRetry`
// attempt (waitForIndexLock → indexLockPath) previously spawned a fresh `git rev-parse --git-path
// index.lock` child process for the SAME dir; land-lib's ~30 run()-per-land call sites now pay
// that cost once each per land instead of once per attempt. Only SUCCESSFUL resolutions are
// cached — a git failure (`dir` not yet a repo, e.g. mid `worktree add`) must not poison later
// calls once the repo exists.
const _indexLockPathCache = new Map();

// Absolute path to the index.lock for the repo backing `dir`. Uses
// `rev-parse --git-path` so it resolves correctly for both the main checkout
// (`.git/index.lock`) and linked worktrees (`.git/worktrees/<n>/index.lock`).
export function indexLockPath(dir) {
  if (_indexLockPathCache.has(dir)) return _indexLockPathCache.get(dir);
  const rel = git(dir, ['rev-parse', '--git-path', 'index.lock']).trim();
  const resolved = isAbsolute(rel) ? rel : resolve(dir, rel);
  _indexLockPathCache.set(dir, resolved);
  return resolved;
}

// plan 2481: a worktree at `dir` can be removed and recreated mid-process (land-lib's ephemeral
// land worktrees) and land on a DIFFERENT admin dir (git
// auto-suffixes when the prior admin dir wasn't fully pruned) — evict the memoized entry so the
// next `indexLockPath(dir)` re-resolves instead of watching a path that no longer exists. A no-op
// if `dir` was never cached (never throws).
export function invalidateIndexLockPath(dir) {
  _indexLockPathCache.delete(dir);
}

// plan 871: an ownerless `index.lock` left by a crashed git process never clears on its
// own, so `waitForIndexLock` would poll its whole budget and then `gitWithLockRetry` would
// throw — blocking a commit indefinitely until someone removes the file by hand (observed
// 2026-06-19 session 752: a stale 11:16 lock blocked a data commit). git's index.lock is an
// EMPTY file (no PID inside), so there is no in-band owner to probe. The 2026-10-29
// plan 5489 incident showed that an age-only sweep can remove a live command's lock
// during a MAIN mirror update and leave a torn index. Liveness takes precedence over
// age: only an idle, empty lock with no evidence of a live git process may be cleared.
export const STALE_LOCK_MS = 30_000;

// plan 6577: the long rule. A lock idle this long is judged by process START TIMES, not by the
// short "any live git process" rule: a git process that started after the lock's last write
// cannot own it. Source: the longest measured live hold of an untouched `index.lock` is about
// 5 minutes (an index rebuild over 114,639 files, infra-debt line 2026-08-30
// `coord-worktree-index-rebuild-reaped-as-stale-lock`), and a cloud deepen fetch, which keeps
// `shallow.lock` for its whole run, is bounded at 600 s per call
// (`scripts/project/cloud-routine-specs.mjs`, the checkout preflight text); 20 minutes is four
// times the first and twice the second. It is a floor under the process proof, never the proof
// itself, except for an empty `index.lock` whose probe failed. No environment knob.
export const LONG_STALE_LOCK_MS = 20 * 60_000;

// plan 6577 E3 (plan body, Execution notes E3, spec pass 2026-11-23): a process whose start time
// is known and is more than this after the lock's mtime cannot own it. `ps` reports whole seconds
// of elapsed time (procps `etimes`); the margin is that 1 s rounding, doubled.
const START_AFTER_MTIME_MARGIN_MS = 2_000;

// plan 6577 E4: three timed runs of the probe command on 2026-11-23 took 1405, 1143 and 1145 ms
// with about ten sessions live (plan 6577, Evidence 7); 6000 ms is about four times the slowest.
const GIT_PROCESS_PROBE_TIMEOUT_MS = 6_000;

// plan 6577 E4: Windows PowerShell 5.1 prints CIM `CreationDate` as "\/Date(<epoch ms>)\/";
// PowerShell 7 prints an ISO string. Anything else is an unknown start time (null).
export function parseCimCreationDate(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string' || !value) return null;
  const m = value.match(/\/Date\((-?\d+)/);
  if (m) return Number(m[1]);
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : null;
}

// Factory keeps process-table parsing parameterized on both supported platforms.
// Ancestors include git commands invoking us through hooks; they are not holders.
export function defaultGitProcessProbe({
  platform = process.platform,
  exec = execFileSync,
  procExists = existsSync,
  readEnviron = (pid) => {
    if (!procExists('/proc'))
      throw Object.assign(new Error('/proc unavailable'), { code: 'ENOSYS' });
    return readFileSync(`/proc/${pid}/environ`, 'utf8');
  },
  readCwd = (pid) => {
    if (!procExists('/proc'))
      throw Object.assign(new Error('/proc unavailable'), { code: 'ENOSYS' });
    return realpathSync(`/proc/${pid}/cwd`);
  },
} = {}) {
  return ({ dir, lockPath, lockPaths = [] } = {}) => {
    const canonical = (path) => {
      try {
        return realpathSync(path);
      } catch {
        return resolve(path);
      }
    };
    const roots = [];
    const rawRoots = [];
    const addRoot = (path) => {
      roots.push(canonical(path));
      rawRoots.push(resolve(path), canonical(path));
    };
    if (dir) addRoot(dir);
    const gitDirs = [];
    for (const path of [lockPath, ...lockPaths].filter(Boolean)) {
      let gitDir = dirname(resolve(path));
      gitDirs.push(canonical(gitDir));
      rawRoots.push(gitDir, canonical(gitDir));
      if (basename(dirname(gitDir)) === 'worktrees') {
        try {
          addRoot(dirname(resolve(gitDir, readFileSync(join(gitDir, 'gitdir'), 'utf8').trim())));
        } catch {
          /* missing registration: retain other evidence */
        }
        gitDir = dirname(dirname(gitDir));
      }
      if (basename(gitDir) === '.git') addRoot(dirname(gitDir));
    }
    const contains = (root, cwd) => {
      const rel = relative(root, cwd);
      return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
    };
    const opts = {
      encoding: 'utf8',
      timeout: GIT_PROCESS_PROBE_TIMEOUT_MS,
      // the Windows table was about 370 KB on 2026-11-24 with ~730 processes (plan 6577 local
      // leg); execFileSync's 1 MB default would turn a busier box into a failed probe.
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    };
    const now = Date.now();
    let rows;
    if (platform === 'win32') {
      // CIM exposes no cwd, so Windows conservatively keeps the box-wide probe.
      // The command line travels base64-encoded: Windows PowerShell 5.1's ConvertTo-Json wrote an
      // unescaped `"` inside a long quoted command line (a session's prompt) and every parse of
      // the whole table failed, on the operator's machine on 2026-11-24 (plan 6577 local leg).
      // Under fail-closed that would spare every lock. A fixture row with a plain `CommandLine`
      // still parses.
      const raw = exec(
        'powershell',
        [
          '-NoProfile',
          '-Command',
          "Get-CimInstance Win32_Process | Select ProcessId,ParentProcessId,@{n='CommandLine64';e={if ($_.CommandLine) {[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($_.CommandLine))} else {''}}},CreationDate | ConvertTo-Json -Compress",
        ],
        opts,
      );
      const parsed = JSON.parse(String(raw));
      rows = (Array.isArray(parsed) ? parsed : [parsed]).map((p) => ({
        pid: Number(p.ProcessId),
        ppid: Number(p.ParentProcessId),
        args:
          typeof p.CommandLine64 === 'string'
            ? Buffer.from(p.CommandLine64, 'base64').toString('utf8')
            : p.CommandLine || '',
        startMs: parseCimCreationDate(p.CreationDate),
      }));
    } else {
      // `etimes` is a procps keyword; a ps without it (BSD/macOS, busybox) throws, so the probe
      // falls back to the pre-6577 columns with unknown start times (which the long rule reads as
      // a possible owner) rather than failing closed on every lock (plan 6577 review).
      let raw;
      let withElapsed = true;
      try {
        raw = exec('ps', ['-eo', 'pid,ppid,etimes,args'], opts);
      } catch (error) {
        // a timeout is a failed probe, never a second 6 s run (plan 6577 review)
        if (error?.code === 'ETIMEDOUT' || error?.signal) throw error;
        withElapsed = false;
        raw = exec('ps', ['-eo', 'pid,ppid,args'], opts);
      }
      rows = String(raw)
        .split(/\r?\n/)
        .flatMap((line) => {
          if (!withElapsed) {
            const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.+)$/);
            return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), args: m[3], startMs: null }] : [];
          }
          const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/);
          if (!m) return [];
          const elapsed = /^\d+$/.test(m[3]) ? Number(m[3]) : null;
          return [
            {
              pid: Number(m[1]),
              ppid: Number(m[2]),
              args: m[4],
              startMs: elapsed === null ? null : now - elapsed * 1000,
            },
          ];
        });
    }
    // plan 6577: every in-scope git process, with its start time and a `maintenance` flag, so the
    // long rule can tell a process that could own a lock from one that started after its last
    // write. `live`/`detail` keep their old meaning: the first ordinary (non-maintenance) one.
    const processes = [];
    const ancestors = new Set();
    let pid = process.pid;
    while (pid && !ancestors.has(pid)) {
      ancestors.add(pid);
      pid = rows.find((p) => p.pid === pid)?.ppid;
    }
    for (const row of rows) {
      // An ancestor (a git command running us through a hook) is never the short-rule holder of
      // an index.lock, but it may hold a ref lock: it is listed, flagged, for the long rule.
      const ancestor = ancestors.has(row.pid);
      const args = row.args.trim();
      const argv0 = args.startsWith('"') ? args.slice(1).split('"')[0] : args.split(/\s+/)[0];
      const binary = argv0.split(/[\\/]/).pop();
      if (!/^(?:(?:headless-)?git(?:\.exe)?|git-.+)$/i.test(binary)) continue;
      const tokens =
        args
          .slice(args.indexOf(argv0) + argv0.length)
          .replace(/^"/, '')
          .trim()
          .match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || [];
      const unquote = (token) => token?.replace(/^(["'])(.*)\1$/, '$2');
      const targets = [];
      let command;
      for (let i = 0; i < tokens.length; i++) {
        const token = unquote(tokens[i]);
        if (['-C', '--git-dir', '--work-tree'].includes(token)) {
          const value = unquote(tokens[++i]);
          if (value) targets.push({ value, chdir: token === '-C' });
          continue;
        }
        const explicit = token.match(/^--(?:git-dir|work-tree)=(.*)$/);
        if (explicit) {
          targets.push({ value: unquote(explicit[1]) });
          continue;
        }
        if (['-c', '--namespace', '--config-env'].includes(token)) {
          i++;
          continue;
        }
        if (token.startsWith('-')) continue;
        command = token;
        break;
      }
      const isPlainGit = /^(?:headless-)?git(?:\.exe)?$/i.test(binary);
      if (
        /^git-(?:credential(?:-.*)?|daemon)(?:\.exe)?$/i.test(binary) ||
        (isPlainGit && /^(?:fsmonitor--daemon|credential(?:-.*)?|daemon)$/i.test(command || ''))
      )
        continue;
      const maintenance = isPlainGit && /^maintenance$/i.test(command || '');
      if (platform !== 'win32' && (roots.length || gitDirs.length)) {
        let cwd;
        try {
          cwd = canonical(readCwd(row.pid));
        } catch (e) {
          if (
            (e?.code === 'ENOENT' || e?.code === 'ESRCH') &&
            procExists('/proc') &&
            !procExists(`/proc/${row.pid}`)
          )
            continue;
          // Retain conservative evidence if cwd cannot be read.
        }
        try {
          const env = String(readEnviron(row.pid)).split('\0');
          for (const entry of env) {
            const m = entry.match(/^(GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE)=(.+)$/);
            if (m) targets.push({ value: m[1] === 'GIT_INDEX_FILE' ? dirname(m[2]) : m[2] });
          }
        } catch (e) {
          if (
            (e?.code === 'ENOENT' || e?.code === 'ESRCH') &&
            procExists('/proc') &&
            !procExists(`/proc/${row.pid}`)
          )
            continue;
          // Unreadable environment supplies no evidence; cwd and argv decide.
        }
        let targetCwd = cwd;
        const explicitTargets = targets.map(({ value, chdir }) => {
          const path = canonical(targetCwd ? resolve(targetCwd, value) : value);
          if (chdir) targetCwd = path;
          return path;
        });
        // ps joins argv without quotes; retain explicit paths containing spaces.
        const rawTarget =
          targets.length > 0 &&
          rawRoots.some((root) => {
            const escaped = root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            return new RegExp(
              `(?:^|\\s)(?:-C\\s+|--(?:git-dir|work-tree)(?:=|\\s+))${escaped}(?=$|[\\/\\\\\\s])`,
            ).test(args);
          });
        if (
          cwd &&
          !roots.some((root) => contains(root, cwd)) &&
          !rawTarget &&
          !explicitTargets.some((path) =>
            [...roots, ...gitDirs].some((root) => contains(root, path)),
          )
        )
          continue;
      }
      processes.push({
        pid: row.pid,
        args,
        startMs: Number.isFinite(row.startMs) ? row.startMs : null,
        maintenance,
        ancestor,
      });
    }
    const holder = processes.find((p) => !p.maintenance && !p.ancestor);
    return holder
      ? { live: true, detail: holder.pid + ' ' + holder.args, processes }
      : { live: false, processes };
  };
}

// plan 4087 T4-C (ledger: clear-stale-worktree-lock-reports-a-failed-delete-as-a-fresh-lock).
// `clearStaleIndexLock` below used to fold FOUR distinct outcomes into a bare boolean:
// (1) lock path unresolvable, (2) lock gone/unstattable, (3) lock present but still FRESH,
// (4) lock present and provably STALE, but `rmSync` itself THREW (a live handle denies the
// delete — EPERM/EBUSY on Windows; `{force:true}` already swallows a plain "already gone",
// so reaching this catch means the delete genuinely failed, not a benign race). Every caller
// that only checked the `false` return then reported outcome 4 as "still fresh — a live op
// may hold it", which is a FALSE reason for a lock that is provably stale and simply could not
// be removed. This detailed form distinguishes the four so a caller can report the truth;
// `clearStaleIndexLock` stays a thin boolean wrapper (`removed` only) for callers that only
// ever needed the yes/no (heal-main.mjs, waitForIndexLock) — their
// behaviour is unchanged.
// Plan 5489 adds a fifth non-removal outcome, `held`, for non-empty locks or live git evidence.
//
// Plan 6577 makes this the ONE gate for every git lock kind heal-main sweeps (`kind`):
// 'index' (default) keeps the short rule for an empty lock (idle past `staleMs` and the probe
// sees no live ordinary git process); any other kind ('ref' — ref-type locks — or 'maintenance'
// — `objects/maintenance.lock`) is passed `staleMs = LONG_STALE_LOCK_MS` by its caller, so a
// younger lock is simply `fresh`. Past LONG_STALE_LOCK_MS the LONG rule applies to every kind: a
// possible owner is any probed git process whose start time is unknown or not more than 2 s
// after the lock's mtime (a `git maintenance` process counts for every kind except 'index').
// A probe that throws, returns nothing, or answers malformed is `held` with reason
// `probe-unavailable`; the one age-only exit left is an EMPTY index.lock idle past
// LONG_STALE_LOCK_MS (it was deleted at 30 s on a failed probe before plan 6577). A non-empty
// index.lock is `held` (`lock-non-empty`, no probe run) until the long rule applies.
export function clearStaleIndexLockDetailed(
  dir,
  {
    staleMs = STALE_LOCK_MS,
    lockPath,
    probe = defaultGitProcessProbe(),
    dry = false,
    kind = 'index',
  } = {},
) {
  let p = lockPath;
  if (!p) {
    try {
      p = indexLockPath(dir);
    } catch {
      return { removed: false, outcome: 'unresolvable', path: null, ageMs: null, error: null };
    }
  }
  let st;
  try {
    st = statSync(p);
  } catch {
    // gone between exists-check and stat, or unstattable
    return { removed: false, outcome: 'absent', path: p, ageMs: null, error: null };
  }
  const ageMs = Date.now() - st.mtimeMs;
  if (ageMs < staleMs) {
    return { removed: false, outcome: 'fresh', path: p, ageMs, error: null }; // still fresh — a live op may hold it
  }
  const isIndex = kind === 'index';
  const long = ageMs >= LONG_STALE_LOCK_MS;
  const nonEmpty = isIndex && st.size > 0;
  const lockName = basename(p);
  let reason = null;
  let holder;
  if (nonEmpty && !long) {
    reason = 'lock-non-empty';
  } else {
    let evidence;
    try {
      evidence = probe({ dir, lockPath: p });
    } catch {
      evidence = undefined;
    }
    const valid =
      evidence &&
      typeof evidence.live === 'boolean' &&
      (evidence.detail === undefined || typeof evidence.detail === 'string');
    if (!valid) {
      // plan 6577 E2: a failed probe never licenses a delete, except the empty index.lock
      // already idle past the long rule (S2).
      if (!(isIndex && !nonEmpty && long)) reason = 'probe-unavailable';
    } else if (long) {
      if (Array.isArray(evidence.processes)) {
        holder = evidence.processes.find(
          (proc) =>
            proc &&
            !(isIndex && (proc.maintenance || proc.ancestor)) &&
            !(
              typeof proc.startMs === 'number' &&
              Number.isFinite(proc.startMs) &&
              proc.startMs > st.mtimeMs + START_AFTER_MTIME_MARGIN_MS
            ),
        );
        if (holder) reason = 'live-git-process: ' + holder.pid + ' ' + holder.args;
      } else if (evidence.live) {
        reason = 'live-git-process: ' + (evidence.detail || 'git process detected');
      }
    } else if (evidence.live) {
      reason = 'live-git-process: ' + (evidence.detail || 'git process detected');
    }
  }
  if (reason) {
    console.error('[coord-git] spared ' + lockName + ' (' + reason + '): ' + p);
    return { removed: false, outcome: 'held', path: p, ageMs, error: null, reason };
  }
  if (dry) return { removed: false, outcome: 'dry-stale', path: p, ageMs, error: null };
  try {
    rmSync(p, { force: true });
    console.error(
      `[coord-git] removed ownerless stale ${lockName} ` +
        `(idle ${Math.round(ageMs / 1000)}s ≥ ${Math.round(staleMs / 1000)}s threshold): ${p}`,
    );
    return { removed: true, outcome: 'removed', path: p, ageMs, error: null };
  } catch (e) {
    // the lock is provably stale but the delete itself failed (a live handle denies it) —
    // this is NOT "still fresh" and callers must not report it that way (plan 4087 T4-C)
    return { removed: false, outcome: 'delete-failed', path: p, ageMs, error: e };
  }
}

// Remove `dir`'s empty index.lock only without live git evidence and past `staleMs` (an ownerless
// crash leftover). Returns true when it removed a stale lock, false otherwise (no lock, lock
// still fresh, path/stat/remove failure, OR a stale lock whose delete itself failed — see
// `clearStaleIndexLockDetailed` above for a caller that needs to tell those apart). Never
// throws — a failure to clear simply falls back to the caller's normal lock-wait. Logs loudly
// when it does remove one so the action is never silent. `lockPath` may be passed to avoid
// re-resolving it inside the poll loop.
export function clearStaleIndexLock(dir, opts = {}) {
  return clearStaleIndexLockDetailed(dir, opts).removed;
}

// Poll until `dir`'s index.lock is absent, up to `attempts` × `delayMs`.
// Returns true if the lock is clear (or never existed / path unresolvable),
// false if it was still held after exhausting the budget. Never throws.
// plan 871: at each poll, if the lock exists but is mtime-stale (ownerless crash
// leftover) it is removed and we return true — so a stuck lock no longer burns the
// whole budget and then wedges the commit. Pass `staleMs: null` to disable the
// stale-clear and poll for absence only (the pre-871 behaviour).
export function waitForIndexLock(
  dir,
  { attempts = 10, delayMs = 500, staleMs = STALE_LOCK_MS, probe } = {},
) {
  let lockPath;
  try {
    lockPath = indexLockPath(dir);
  } catch {
    return true; // can't resolve the lock path → don't block the caller
  }
  // plan 6577 Done-when 4: one probe per wait, not one per poll. A throw is remembered as a
  // failed probe (undefined), which the gate reads as `probe-unavailable`.
  const processProbe = probe || defaultGitProcessProbe();
  let probed = false;
  let evidence;
  const onceProbe = (context) => {
    if (!probed) {
      probed = true;
      try {
        evidence = processProbe(context);
      } catch {
        evidence = undefined;
      }
    }
    return evidence;
  };
  const tryStaleClear = () =>
    staleMs != null && clearStaleIndexLock(dir, { staleMs, lockPath, probe: onceProbe });
  for (let waited = 0; waited < attempts; waited++) {
    if (!existsSync(lockPath)) return true;
    if (tryStaleClear()) return true;
    sleepSync(delayMs);
  }
  if (!existsSync(lockPath)) return true;
  if (tryStaleClear()) return true;
  return !existsSync(lockPath);
}

// Run a git command, but first wait for any in-flight index.lock to clear
// (another parallel session mid add/commit/stash/pull on the SAME shared
// `.git` — the structural collision class plan 230 closes). If git still
// fails with a lock-contention message (the check→exec race: a sibling grabbed
// the lock between our `existsSync` and git's own acquisition), back off and
// retry the whole sequence. plan 980: ALSO retry a TRANSIENT index-WRITE failure
// (`unable to write new index file`) on the same backoff — git acquired the lock
// fine and DID the work, only the final `.git/index` write failed (a brief Windows
// AV/file-lock on the index). plan 983: ALSO retry a TRANSIENT ref-lock race
// (`cannot lock ref 'HEAD': is at X but expected Y`) — a sibling moved local HEAD between
// this commit's HEAD-read and its ref-write, so the commit did NOT land; the retry re-reads
// the now-current HEAD and succeeds. plan 2471: ALSO retry the fetch-side analogue
// (`fetching ref … failed: incorrect old value provided`) — a sibling advanced origin/master
// between our fetch's read and write of the remote-tracking ref; the retry re-fetches against
// the now-current value and succeeds. Surfaces a clean, attributable error if none clear.
// A non-lock, non-transient git failure is re-thrown immediately, untouched.
// opts: { attempts=10, delayMs=500, _git=git, ...execFileSyncOpts }. `_git` is a test
// seam (the real low-level git runner by default) so the retry loop can be driven
// without a real transient-index-write failure, which cannot be provoked on demand.
export function gitWithLockRetry(
  dir,
  args,
  { attempts = 10, delayMs = 500, _git = git, ...gitOpts } = {},
) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    waitForIndexLock(dir, { attempts, delayMs });
    try {
      return _git(dir, args, gitOpts);
    } catch (e) {
      const out = errText(e);
      // plan 1771: corrupt shared .git metadata never self-heals by retrying — annotate with
      // the git-metadata-heal pointer and surface immediately instead of burning the backoff.
      if (isMetadataCorruption(out)) throw annotateMetadataCorruption(e);
      // not a lock problem AND not the transient index-write AND not a ref-lock/ref-update race — surface as-is
      if (
        !LOCK_RX.test(out) &&
        !isTransientIndexWrite(out) &&
        !isRefLockRace(out) &&
        !isRefUpdateRace(out)
      )
        throw e;
      lastErr = e;
      sleepSync(delayMs);
    }
  }
  const err = new Error(
    `coord-git: \`git ${args.join(' ')}\` blocked by index.lock / transient index-write / ref-lock race / ref-update race after ${attempts} attempts`,
  );
  err.cause = lastErr;
  // plan 2479 finding 2: lift the FINAL attempt's raw stdout/stderr onto the exhaustion error
  // alongside .cause — a caller composing an operator-facing detail from
  // `e.stdout || e.stderr || e.message` (land-lib.mjs's conflictDetail/pushDetail) previously
  // only ever saw this synthetic message on exhaustion, losing git's actual diagnostic. The
  // wording above is unchanged — callers and operators grep the "blocked by index.lock" text.
  err.stdout = lastErr?.stdout;
  err.stderr = lastErr?.stderr;
  throw err;
}

// ── plan 4087 T1: a hard deadline on every coord git child ───────────────────────────────────
// History: the retired disposable coord checkout's fetch/reset/clean (and claim-plan's own copy of
// that trio) ran under the coord-write lock with NO outer timeout, so a `fetch` or `reset --hard`
// that hung on I/O or network held the lock indefinitely (the 10-25 min wedge
// docs/handoff/infra-debt.md records eleven times between 2026-08-30 and 2026-09-13). Per-child
// cap derivation (S8, do not re-derive): git-dominated coord ops measured p95 ~26s over 20h of
// .git/coord-op-journal.jsonl (2026-09-22, plan 4087 T0/S8); 26 x 3 rounded up for headroom.
// NOT currently reused by T3 (review key 108u56a, 2026-09-22): coord-child-probe.mjs's
// HUNG_COORD_CHILD_KILL_AGE_MS is still `null` and heal-main's `--kill-hung-coord-children` CLI
// still requires an explicit `--kill-age-ms=<n>` override — verified by reading
// coord-child-probe.mjs, which neither imports nor reads this constant. Wiring T3's
// kill-eligibility ceiling to this value (coord-child-probe.mjs's own header names it as the plan)
// is future work, not something already done — do not restate it as done here until that file
// actually imports it.
export const COORD_CHECKOUT_GIT_TIMEOUT_MS = 90_000;

// Named failure seam (S7/T1). A coord git child that outlives its bound (COORD_CHECKOUT_GIT_TIMEOUT_MS by default)
// is a WEDGE, not ordinary contention — callers distinguish it STRUCTURALLY (err.code /
// err.coordCheckoutTimeout), never by message text, matching every other named seam in this file
// (legacy coordContention diagnostics and pushUnverified).
export const COORD_CHECKOUT_TIMEOUT = 'COORD_CHECKOUT_TIMEOUT';

// The ONE shared bounded wrapper around gitWithLockRetry for a coord git child (S7). Since plan
// 5400 its caller is publishToRef's push (capped at COORD_PUSH_TIMEOUT_MS) — never a second,
// inline timeout+reap copy: that duplication is exactly the drift class kill-tree.mjs's own file
// header exists to prevent.
//
// MECHANISM (verified empirically against this Node, not assumed — see coord-git.test.mjs).
// execFileSync/spawnSync accept a native `timeout` (ms) option: internally, Node polls a deadline
// and — on expiry — kills the DIRECT child and throws with `err.code === 'ETIMEDOUT'` and
// `err.pid` set to the killed child's pid (checkExecSyncError merges the spawnSync result's
// pid/signal/status onto the thrown Error; `err.killed` is NOT set on Windows, so `code` is the
// only reliable discriminator — do not key on `.killed`). gitWithLockRetry's own transient-error
// classifiers (LOCK_RX / isTransientIndexWrite / isRefLockRace / isRefUpdateRace /
// isMetadataCorruption) never match "ETIMEDOUT" text, so a timeout is never mistaken for lock
// contention and never silently retried into a second, equally long hang — it surfaces on the
// FIRST expiry, here.
//
// Native `timeout` kills only the DIRECT child. On Windows a `git fetch` also spawns
// `git-remote-https`, which is not in the same job/process-group the native kill reaches and keeps
// running (and keeps holding whatever made the fetch hang) — this is the exact "no tool can clear
// it" failure T1 exists to remove. killProcessTree (kill-tree.mjs) reaps the rest of the tree:
// win32 `taskkill /pid <pid> /T /F` against the dead child's own pid; POSIX a pid->ppid descendant
// walk + child-first SIGTERM. Passed a minimal ChildProcess-shaped object because execFileSync
// gives us only a pid, not a real ChildProcess — killProcessTree's own contract only reads
// `.pid`/`.killed`/`.exitCode`/`.signalCode` off its argument, so this satisfies it without lying
// about anything killProcessTree would otherwise infer from a live handle.
//
// SYNCHRONOUS BY CONSTRUCTION (the plan's own hard constraint): the coord write spine
// (coordWrite -> publishToRef, and gitRaw's execFileSync) is synchronous, and
// converting any of it to async would ripple through the entire coordination spine — which is
// exactly why this is built on execFileSync's native `timeout` option and NOT on
// spawnWithTreeKill (kill-tree.mjs), which is spawn()-based and asynchronous.
//
// `timeoutMs` is a parameter (never a bare module-constant read) so tests inject a short cap
// instead of racing the real 90s one.
// Shared by boundedGitWithLockRetry and boundedGit below: given a caught error, either rethrow
// it untouched (not a timeout) or reap the child's whole process tree and re-raise it as the
// named COORD_CHECKOUT_TIMEOUT wedge. Extracted so the two callers — one wrapping a whole
// gitWithLockRetry invocation, the other bounding a single raw git() call for a `_git`-shaped
// seam (plan 4087 T2) — cannot drift on the kill+rename mechanics.
function raiseCoordCheckoutTimeout(e, { dir, args, timeoutMs, _killTree }) {
  if (e?.code !== 'ETIMEDOUT') throw e;
  if (Number.isInteger(e.pid)) {
    // Best-effort by contract (killProcessTree itself never throws) — but guard anyway: a
    // reap failure must never mask the timeout error we are about to throw.
    try {
      _killTree({ pid: e.pid, killed: false, exitCode: null, signalCode: null }, { force: true });
    } catch {
      /* killProcessTree already never throws; this is belt-and-braces for an injected seam */
    }
  }
  const err = new Error(
    `coord-git: \`git ${args.join(' ')}\` against ${dir} did not finish within ` +
      `${Math.round(timeoutMs / 1000)}s — killed (tree reaped). This is a coord git WEDGE ` +
      `(${COORD_CHECKOUT_TIMEOUT}), not ordinary contention; if it recurs, inspect the box.`,
  );
  err.code = COORD_CHECKOUT_TIMEOUT;
  err.coordCheckoutTimeout = true;
  err.coordCheckoutTimeoutMs = timeoutMs;
  err.cause = e;
  throw err;
}

export function boundedGitWithLockRetry(
  dir,
  args,
  {
    env,
    _git = git,
    timeoutMs = COORD_CHECKOUT_GIT_TIMEOUT_MS,
    _killTree = killProcessTree,
    ...gitOpts
  } = {},
) {
  try {
    return gitWithLockRetry(dir, args, { env, _git, timeout: timeoutMs, ...gitOpts });
  } catch (e) {
    raiseCoordCheckoutTimeout(e, { dir, args, timeoutMs, _killTree });
  }
}

// plan 4087 T2: the single-call form, a `_git`-shaped seam ((dir, args, opts) => string, the
// same signature `git`/every `_git` parameter in this file already uses). The one git child it
// spawns is capped at `timeoutMs`; on expiry the tree is reaped and the same named
// COORD_CHECKOUT_TIMEOUT seam boundedGitWithLockRetry raises is raised here too, so a caller
// catching one catches both. Callers: claim-plan's and next-plan-id's ref pushes, move-plan's
// origin reads.
export function boundedGit(
  dir,
  args,
  {
    timeoutMs = COORD_CHECKOUT_GIT_TIMEOUT_MS,
    _git = git,
    _killTree = killProcessTree,
    ...opts
  } = {},
) {
  try {
    return _git(dir, args, { ...opts, timeout: timeoutMs });
  } catch (e) {
    raiseCoordCheckoutTimeout(e, { dir, args, timeoutMs, _killTree });
  }
}

// Recognise a push rejected because origin advanced (a parallel session pushed
// to the shared master between our last sync and our push) — vs a hook/other
// failure we must surface. Covers both the push-reject wording and git's
// "Not possible to fast-forward" from a failed ff-only pull.
export function isNonFastForward(e) {
  const out = errText(e);
  return /non-fast-forward|fetch first|\[rejected\]|! \[remote rejected\]|not possible to fast-forward|cannot be fast-forwarded/i.test(
    out,
  );
}

// Recognise the transient FETCH_HEAD multi-branch race (plan 868). Under ~5–7 parallel
// sessions sharing one `.git`, concurrent `git fetch`es can leave MULTIPLE for-merge
// branches in FETCH_HEAD, so a subsequent `git pull --ff-only` / `git merge FETCH_HEAD`
// dies with `fatal: Cannot fast-forward to multiple branches.` This is NOT an index.lock
// and NOT a non-ff rejection — isNonFastForward deliberately does not match it — but a
// distinct, purely transient condition a clean re-fetch resolves (reproduced twice in one
// pickup, session 818). Kept separate so the retry stays scoped to exactly this error.
export function isMultiBranchFastForward(e) {
  const out = errText(e);
  return /fast-forward to multiple branches/i.test(out);
}

// Fast-forward local master to the origin tip, resilient to the transient FETCH_HEAD
// multi-branch race (plan 868). The drop-in replacement for `git pull --ff-only origin
// master` in the coordination tools, with two changes:
//   1. fetch THEN `merge --ff-only origin/master` — merges a SINGLE ref (the remote-
//      tracking branch), never the possibly-multi-entry FETCH_HEAD, so the
//      "Cannot fast-forward to multiple branches" error cannot arise from the merge
//      itself.
//   2. the whole fetch+merge is retried on that error anyway — belt-and-suspenders: a
//      stray multi-branch FETCH_HEAD left by a racing fetch is cleared by our own fresh
//      fetch — with jittered backoff to desync the parallel-session herd. index.lock
//      contention is absorbed by the inner gitWithLockRetry.
// Behaviour is otherwise identical to `pull --ff-only`: a clean ff when behind, a no-op
// when up to date, and a surfaced "Not possible to fast-forward" when local master has
// diverged (commits origin lacks) — that is NOT the race, so it is surfaced, not retried.
// Seams (the fetch+merge step, the sleep) are injectable for unit tests.
// Advance using Git's own exclusive index lock. A private index lets already-published
// bytes converge without staging or unstaging foreign work in the shared index.
// plan 5519: the slow part (diff, index read, worktree hashing) runs WITHOUT the lock, in a
// handful of batched spawns; only a short critical section holds `.git/index.lock`. The old
// shape held an empty lock across ~6 spawns per changed path, so a sibling's stale-lock sweeper
// removed it mid-run and the final rename installed a foreign empty lock as `.git/index`.
const MIRROR_TEMP_PREFIX = 'mirror-index-';
const MIRROR_TEMP_MAX_AGE_MS = 60 * 60 * 1000;

function mirrorError(outcome, message) {
  return Object.assign(new Error(`${outcome}: ${message}`), { outcome });
}

// A stage-0 entry as `ls-files -s` prints it, or '' for an absent side (mode 000000).
const stageZero = (mode, oid) => (/^0+$/.test(mode) ? '' : `${mode} ${oid} 0`);

// path -> '<mode> <oid> <stage>'; a path with several stages maps to 'conflict', which no
// side ever equals, so an unmerged path is never absorbed.
function parseIndexEntries(text) {
  const entries = new Map();
  for (const rec of text.split('\0')) {
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const p = rec.slice(tab + 1);
    entries.set(p, entries.has(p) ? 'conflict' : rec.slice(0, tab));
  }
  return entries;
}

// Every blob each path held in the range `from..to`, as stage-0 entries: the pre- and
// post-image of each commit that touched it, so every version origin ever published for it
// since MAIN's HEAD, merge resolutions included (`-m`). One path-limited `log --raw` spawn; a
// long list reads the whole range. `from` null reads all of `to`'s history. `absence` (plan
// 6870) also records '' when a commit in the range added or deleted the path, so "absent" counts
// as one of its states; the HEAD..target caller leaves it off and keeps its plan 5781 meaning.
const RANGE_PATHSPEC_MAX = 200;
// plan 6870: how far behind HEAD a staged entry may come from and still count as published
// history. Source: the MAIN checkout's HEAD reflog measured 2026-11-28 (2,286 moves from
// 2026-10-29 to 2026-11-28, each counted in first-parent commits of origin/master): median 2,
// p90 8, p99 46, largest 196 (a checkout to origin/master on 2026-11-06); the 2026-11-27
// sighting needed 5. The residue sweep clears stale entries at every settle, so one HEAD move is
// what this window has to cover.
const MIRROR_HISTORY_WINDOW = 200;
function rangeBlobs(from, to, paths, raw, { absence = false } = {}) {
  const seen = new Map(paths.map((p) => [p, new Set()]));
  if (!paths.length) return seen;
  const args = [
    'log',
    '--format=',
    '--raw',
    '-z',
    '--no-abbrev',
    '--no-renames',
    '-m', // a merge's own resolution is a blob origin published too
    from ? `${from}..${to}` : to,
  ];
  if (paths.length <= RANGE_PATHSPEC_MAX) args.push('--', ...paths);
  const recs = raw(args, { env: { GIT_LITERAL_PATHSPECS: '1' } }).split('\0');
  for (let i = 0; i + 1 < recs.length; i++) {
    const rec = recs[i].replace(/^\n+/, '');
    if (!rec.startsWith(':')) continue;
    const set = seen.get(recs[++i]);
    if (!set) continue;
    const [srcMode, mode, srcOid, oid] = rec.slice(1).split(' ');
    for (const e of [stageZero(srcMode, srcOid), stageZero(mode, oid)])
      if (e || absence) set.add(e);
  }
  return seen;
}

// plan 6870: every state each path held in the `window` first-parent commits behind HEAD
// (absence included). Every commit reachable from HEAD is published once HEAD is an ancestor of
// the target, which settleMainMirror checks before it computes anything.
function windowBlobs(head, paths, raw, window) {
  const base = raw([
    'rev-list',
    '--first-parent',
    '--max-count=1',
    `--skip=${window}`,
    head,
  ]).trim();
  return rangeBlobs(base || null, head, paths, raw, { absence: true });
}

const oidOf = (entry) => (entry ? entry.split(' ')[1] : '');
const REGULAR_MODES = ['100644', '100755'];

// Lock-free compute pass (plan 5781): which changed paths are safe for the mirror to take.
// A path is safe when its index entry is HEAD's, the target's, or any blob the path had in
// HEAD..target (the last clears the mirror's own staged residue from a refused settle), AND its
// work-tree bytes, hashed with filters, are the target's blob (absorbed as is) or any other blob
// the path had in that range or at HEAD (absorbed with a rewrite to the target bytes, done under
// the lock by installMirrorIndex). Every such byte string is already on origin, so replacing it
// loses nothing. Anything else, a third staged version or bytes never published, is `kept` and
// left to Git's own refusal. A path that is clean against HEAD is left to the native fast-forward.
//
// plan 6870: the index side also accepts a state the path held in the `window` commits behind
// HEAD. MAIN's index has no publish route (hand commits are refused there and push-master
// publishes disk bytes), so a staged entry that is published history holds no work. The disk
// side does NOT widen: an old version written to disk is a revert push-master would publish.
// Paths the range does not change get the same index test (the residue sweep): a staged entry
// from the window over a file that equals HEAD is put back to HEAD's entry, file untouched.
// `keptReasons` says per kept path which side failed: 'disk' (bytes never published), 'mode'
// (an exec-bit mismatch) or 'staged' (a staged entry in no commit of the window).
function computeMirrorAbsorb(mainDir, head, target, raw, { window = MIRROR_HISTORY_WINDOW } = {}) {
  const diff = raw(['diff', '--raw', '-z', '--no-abbrev', '--no-renames', head, target]).split(
    '\0',
  );
  const changed = [];
  for (let i = 0; i + 1 < diff.length && diff[i].startsWith(':'); i += 2) {
    const [srcMode, mode, srcOid, oid] = diff[i].slice(1).split(' ');
    changed.push({
      p: diff[i + 1],
      mode,
      oid,
      before: stageZero(srcMode, srcOid),
      next: stageZero(mode, oid),
    });
  }
  // Residue candidates: paths the range leaves alone whose staged entry differs from HEAD's.
  const changedPaths = new Set(changed.map((c) => c.p));
  const cachedDiff = raw([
    'diff-index',
    '--cached',
    '--raw',
    '-z',
    '--no-abbrev',
    '--no-renames',
    head,
  ]).split('\0');
  const residueRaw = [];
  for (let i = 0; i + 1 < cachedDiff.length && cachedDiff[i].startsWith(':'); i += 2) {
    const p = cachedDiff[i + 1];
    if (changedPaths.has(p)) continue;
    const [headMode, , headOid] = cachedDiff[i].slice(1).split(' ');
    const absentAtHead = /^0+$/.test(headMode);
    if (!absentAtHead && !REGULAR_MODES.includes(headMode)) continue;
    residueRaw.push({ p, mode: headMode, oid: headOid, before: stageZero(headMode, headOid) });
  }
  const none = { absorb: [], kept: [], keptReasons: [], leftStaged: [] };
  if (!changed.length && !residueRaw.length) return none;
  const staged = parseIndexEntries(raw(['ls-files', '-s', '-z']));
  const absorb = [];
  const hash = [];
  // { c, disk }: disk is the work-tree hash, or null when the file is absent.
  const candidates = [];
  for (const c of changed) {
    c.index = staged.get(c.p) ?? '';
    const indexOk = c.index === c.before || c.index === c.next;
    const abs = join(mainDir, c.p);
    if (!existsSync(abs)) {
      if (c.next) continue; // a published path missing on disk: Git's own path decides
      if (indexOk) absorb.push(c);
      else candidates.push({ c, disk: null });
      continue;
    }
    // Regular files only; symlinks and submodules take Git's ordinary safe refusal path.
    if (!lstatSync(abs).isFile() || (c.next && !REGULAR_MODES.includes(c.mode))) continue;
    hash.push(c);
  }
  // A residue path qualifies only while its work tree equals HEAD: absent where HEAD lacks it,
  // else a regular file whose bytes (and exec bit) are HEAD's. Its file is never written.
  const residue = [];
  const residueHash = [];
  for (const c of residueRaw) {
    c.index = staged.get(c.p) ?? '';
    c.next = c.before;
    if (c.index === 'conflict') continue; // an unmerged path is never absorbed
    if (c.index && !REGULAR_MODES.includes(c.index.split(' ')[0])) continue;
    let st = null;
    try {
      st = lstatSync(join(mainDir, c.p));
    } catch (e) {
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') continue;
    }
    if (!c.before) {
      if (!st) residue.push(c);
      continue;
    }
    if (st?.isFile()) residueHash.push(c);
  }
  const toHash = [...hash, ...residueHash];
  const oids = new Map();
  let filemode = true;
  if (toHash.length) {
    // `--stdin-paths` splits on newlines and unquotes a leading C-style quote, so such rare
    // names are hashed one by one.
    const odd = (c) => c.p.includes('\n') || c.p.startsWith('"');
    const batch = toHash.filter((c) => !odd(c));
    if (batch.length) {
      const out = raw(['hash-object', '--stdin-paths'], {
        input: batch.map((c) => `${c.p}\n`).join(''),
      })
        .trim()
        .split('\n');
      batch.forEach((c, i) => oids.set(c.p, out[i]));
    }
    for (const c of toHash.filter(odd)) oids.set(c.p, raw(['hash-object', '--', c.p]).trim());
    try {
      filemode = raw(['config', '--bool', 'core.filemode']).trim() === 'true';
    } catch (e) {
      if (e.status !== 1) throw e; // unset: Git's own default (true)
    }
  }
  const execOk = (c) =>
    !filemode || Boolean(lstatSync(join(mainDir, c.p)).mode & 0o111) === (c.mode === '100755');
  for (const c of hash) {
    const disk = oids.get(c.p);
    c.modeOk = !c.next || execOk(c);
    const indexOk = c.index === c.before || c.index === c.next;
    if (indexOk && c.next && disk === c.oid && c.modeOk) absorb.push(c);
    else if (c.index === c.before && c.before && disk === oidOf(c.before))
      continue; // clean
    else candidates.push({ c, disk });
  }
  for (const c of residueHash) if (oids.get(c.p) === c.oid && execOk(c)) residue.push(c);
  if (!candidates.length && !residue.length)
    return { absorb, kept: [], keptReasons: [], leftStaged: residueRaw.map((c) => c.p) };
  const history = rangeBlobs(
    head,
    target,
    candidates.map(({ c }) => c.p),
    raw,
  );
  const judged = candidates.map(({ c, disk }) => {
    const blobs = history.get(c.p);
    const published = new Set([...blobs].map(oidOf));
    if (c.before) published.add(oidOf(c.before));
    let side = '';
    if (disk && !published.has(disk)) side = 'disk';
    else if (disk && c.modeOk === false) side = 'mode';
    else if (!(c.index === c.before || c.index === c.next || blobs.has(c.index))) side = 'staged';
    return { c, disk, side };
  });
  // The window look-up runs only when some path needs it: a staged-side failure over a disk side
  // that passes, or a residue candidate. One spawn for all of them.
  const needWindow = [
    ...judged.filter((j) => j.side === 'staged' && j.c.index !== 'conflict').map((j) => j.c.p),
    ...residue.map((c) => c.p),
  ];
  const past = needWindow.length ? windowBlobs(head, needWindow, raw, window) : new Map();
  const kept = [];
  const keptReasons = [];
  for (const { c, disk, side } of judged) {
    if (side && !(side === 'staged' && past.get(c.p)?.has(c.index))) {
      kept.push(c.p);
      keptReasons.push({ path: c.p, side, staged: c.index === 'conflict' ? '' : oidOf(c.index) });
      continue;
    }
    // disk === null: a deletion already gone from disk, only the index entry to take.
    if (disk && disk !== c.oid) c.rewrite = disk;
    absorb.push(c);
  }
  // A residue entry this settle does not take is normally no bar to the fast-forward (Git keeps
  // the index entry of a path HEAD and the target agree on); every one is named in `leftStaged`,
  // whatever stopped it (not published history, a file that differs from HEAD, a conflict).
  const taken = new Set();
  for (const c of residue) {
    if (!past.get(c.p)?.has(c.index)) continue;
    // HEAD's entry back in the private index; mode 000000 removes a path HEAD lacks.
    if (!c.before) c.mode = '000000';
    absorb.push(c);
    taken.add(c.p);
  }
  const leftStaged = residueRaw.filter((c) => !taken.has(c.p)).map((c) => c.p);
  return { absorb, kept, keptReasons, leftStaged };
}

// Put `bytes` back as `.git/index` under a fresh lock of our own, only while the index is still
// the file this run installed (`isOurs`). Re-checked under the lock: no Git writer can replace
// the index while we hold it. Returns false when a later writer's index was left as is.
function restoreMirrorIndex(index, lock, bytes, isOurs) {
  const fd = openSync(lock, 'wx');
  let installed = false;
  try {
    if (!isOurs()) return false;
    writeFileSync(fd, bytes);
    closeSync(fd);
    renameSync(lock, index);
    installed = true;
  } finally {
    if (!installed) {
      try {
        closeSync(fd);
      } catch {
        /* already closed */
      }
      rmSync(lock, { force: true });
    }
  }
  return true;
}

// The critical section: everything that must see the index exactly as it is. Every Git writer
// takes the same lock, so once we hold it the index cannot change under us: no compare, no
// rebuild loop. Returns 'installed', or 'head-moved' (lock released) for one recompute.
function installMirrorIndex({
  mainDir,
  index,
  lock,
  head,
  absorb,
  run,
  raw,
  readFiltered,
  beforeRename,
  absorbed,
  rewritten,
}) {
  let fd;
  let lockId;
  let temp;
  // The lock is ours only while its path still names the file we created and last wrote. The
  // inode alone is not enough: Linux hands an unlinked inode number straight to the next file,
  // so a swept-and-recreated lock can carry ours. BigInt: a plain Number loses precision on
  // Windows file ids and nanosecond times.
  const idOf = (st) => `${st.dev}:${st.ino}:${st.birthtimeNs}:${st.ctimeNs}:${st.size}`;
  const ownsLock = () => {
    if (!lockId) return false;
    try {
      return idOf(statSync(lock, { bigint: true })) === lockId;
    } catch {
      return false;
    }
  };
  try {
    fd = openSync(lock, 'wx');
    lockId = idOf(fstatSync(fd, { bigint: true }));
    if (run(['rev-parse', 'HEAD']) !== head) return 'head-moved';
    temp = mkdtempSync(join(tmpdir(), MIRROR_TEMP_PREFIX));
    const privateIndex = join(temp, 'index');
    const env = { GIT_INDEX_FILE: privateIndex };
    const original = readFileSync(index);
    writeFileSync(privateIndex, original);
    // Re-read only to drop a path staged differently since the lock-free pass.
    const current = parseIndexEntries(raw(['ls-files', '-s', '-z'], { env }));
    const unchanged = absorb.filter((a) => {
      const now = current.get(a.p) ?? '';
      return now === a.index || now === a.before || now === a.next;
    });
    // plan 5781: a path proven to hold an already-published blob other than the target's is
    // rewritten to the target bytes, compare-and-write: re-hash it, and write only while it still
    // holds the proven blob; a path changed since the proof is dropped and left to Git's refusal.
    // No Git writer can touch the work tree under our index lock, but an editor can: the window
    // between this re-hash and the write is the same microsecond class as the accepted
    // `mirror-settle-residual-lock-races` line in docs/handoff/infra-debt.md.
    const settled = unchanged.filter((a) => {
      if (!a.rewrite) return true;
      const abs = join(mainDir, a.p);
      let now = '';
      try {
        now = lstatSync(abs).isFile() ? raw(['hash-object', '--', a.p]).trim() : '';
      } catch {
        return false; // gone or unreadable since the proof
      }
      if (now !== a.rewrite) return false;
      if (!a.next) unlinkSync(abs);
      else {
        // Through filters (`* text=auto`, core.autocrlf): the bytes Git itself would check out.
        writeFileSync(abs, readFiltered(a.p, a.oid));
      }
      rewritten.push(a.p);
      return true;
    });
    absorbed.push(...settled.map((a) => a.p));
    const lines = settled.map((a) => `${a.mode} ${a.oid}\t${a.p}\0`); // mode 000000 removes the path
    if (lines.length) raw(['update-index', '-z', '--index-info'], { env, input: lines.join('') });
    const bytes = readFileSync(privateIndex);
    // Install BEFORE native ff. A crash here leaves only already-published paths staged,
    // with HEAD unchanged; the next invocation can finish without guessing or resetting.
    writeFileSync(fd, bytes);
    const written = fstatSync(fd, { bigint: true });
    lockId = idOf(written);
    closeSync(fd);
    fd = undefined;
    beforeRename({ lock, index });
    if (!ownsLock()) {
      lockId = undefined;
      throw mirrorError(
        'lock-replaced',
        'another process removed or replaced .git/index.lock mid-update; left it in place, .git/index unchanged',
      );
    }
    renameSync(lock, index);
    lockId = undefined;
    // Judge only a file that is still ours: a later writer may already have replaced it, and
    // its index is never reverted here. A filesystem reporting inode 0 gives no identity, so a
    // short index there is refused but never restored over.
    const known = written.ino !== 0n;
    const isOurs = (st = statSync(index, { bigint: true })) =>
      known && st.dev === written.dev && st.ino === written.ino;
    const installed = statSync(index, { bigint: true });
    const size = Number(installed.size);
    if ((!known || isOurs(installed)) && size !== bytes.length) {
      let restored = 'the previous index was restored';
      try {
        if (!known) restored = 'no file identity on this volume, not restored';
        else if (!restoreMirrorIndex(index, lock, original, () => isOurs()))
          restored = 'a later writer had replaced it, left as is';
      } catch (e) {
        restored = `restoring the previous index failed (${errSummary(e, { max: 80 })})`;
      }
      throw mirrorError(
        'index-size-mismatch',
        `.git/index was installed at ${size} bytes, not ${bytes.length}; ${restored}`,
      );
    }
    return 'installed';
  } finally {
    // Each cleanup step stands alone, the temp dir first, so no earlier throw can skip it.
    if (temp) {
      try {
        rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
      } catch {
        /* swept at the next heal-main start */
      }
    }
    if (fd !== undefined) {
      try {
        lockId = idOf(fstatSync(fd, { bigint: true }));
      } catch {
        /* keep the last identity we recorded */
      }
      try {
        closeSync(fd);
      } catch {
        /* nothing left to release */
      }
      fd = undefined;
    }
    if (ownsLock()) {
      try {
        rmSync(lock, { force: true });
      } catch {
        /* a stale-lock sweep reports it */
      }
    }
  }
}

// Seams (tests only): `_git` replaces the spawn, `afterCompute` runs between the lock-free pass
// and the lock, `beforeRename` runs after the lock is written and before it is installed.
// `historyWindow` (plan 6870) is how many first-parent commits behind HEAD a staged entry may
// come from and still count as published history; tests pass a small one.
export function settleMainMirror(
  mainDir,
  target,
  {
    historyWindow = MIRROR_HISTORY_WINDOW,
    beforeFastForward = () => {},
    afterCompute = () => {},
    beforeRename = () => {},
    _git = git,
  } = {},
) {
  const raw = (args, { env = {}, ...opts } = {}) =>
    String(_git(mainDir, args, { ...opts, env: { GIT_OPTIONAL_LOCKS: '0', ...env } }) ?? '');
  const run = (args, opts) => raw(args, opts).trim();
  const readFiltered = (p, oid) =>
    Buffer.from(
      _git(mainDir, ['cat-file', '--filters', `--path=${p}`, oid], {
        encoding: 'buffer',
        env: { GIT_OPTIONAL_LOCKS: '0' },
      }),
    );
  const index = resolve(mainDir, run(['rev-parse', '--git-path', 'index']));
  const lock = `${index}.lock`;
  for (let pass = 1; ; pass++) {
    const head = run(['rev-parse', 'HEAD']);
    raw(['merge-base', '--is-ancestor', head, target]);
    const { absorb, kept, keptReasons, leftStaged } = computeMirrorAbsorb(
      mainDir,
      head,
      target,
      raw,
      {
        window: historyWindow,
      },
    );
    afterCompute({ pass });
    const absorbed = [];
    const rewritten = [];
    const installed = installMirrorIndex({
      mainDir,
      index,
      lock,
      head,
      absorb,
      run,
      raw,
      readFiltered,
      beforeRename,
      absorbed,
      rewritten,
    });
    if (installed === 'head-moved') {
      if (pass < 2) continue;
      throw mirrorError('head-moved', 'MAIN HEAD moved twice while preparing its mirror index');
    }
    beforeFastForward();
    try {
      run(['merge', '--ff-only', '--no-edit', target]);
    } catch (e) {
      // plan 5781: name the changed paths kept as unpublished work (heal-main reports them);
      // plan 6870: `keptReasons` says which side of each kept path failed.
      throw Object.assign(e, { kept, keptReasons, leftStaged, absorbed, rewritten });
    }
    return { settled: true, absorbed, rewritten, kept, keptReasons, leftStaged };
  }
}

// heal-main's start-of-run sweep: a killed settle leaks its private index dir (~20 MB on MAIN).
// A live settle holds its dir only for the critical section, so an hour-old one is dead.
export function sweepStaleMirrorTemps({
  root = tmpdir(),
  now = Date.now(),
  maxAgeMs = MIRROR_TEMP_MAX_AGE_MS,
  dry = false,
} = {}) {
  const removed = [];
  const failed = [];
  let names = [];
  try {
    names = readdirSync(root);
  } catch {
    return { removed, failed };
  }
  for (const name of names) {
    if (!name.startsWith(MIRROR_TEMP_PREFIX)) continue;
    const dir = join(root, name);
    try {
      const st = lstatSync(dir);
      if (!st.isDirectory() || now - st.mtimeMs < maxAgeMs) continue;
      if (!dry) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
      removed.push(dir);
    } catch (e) {
      failed.push(`${dir} (${errSummary(e, { max: 80 })})`);
    }
  }
  return { removed, failed };
}

export function ffMasterFromOrigin(
  mainDir,
  { attempts = 5, env, _ffStep, _sleep = sleepSync } = {},
) {
  const step =
    _ffStep ||
    (() => {
      gitWithLockRetry(mainDir, ['fetch', 'origin', 'master'], { env });
      settleMainMirror(mainDir, 'origin/master');
    });
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      step();
      return;
    } catch (e) {
      if (!isMultiBranchFastForward(e)) throw e; // any other error → surface immediately
      lastErr = e;
      _sleep(backoffMs(i, { base: 300, cap: 4000 }));
    }
  }
  const err = new Error(
    `coord-git: ff-sync of master blocked by the FETCH_HEAD multi-branch race after ${attempts} attempts`,
  );
  err.cause = lastErr;
  throw err;
}

// Did the commit we just attempted actually land at HEAD? The authoritative half-land signal
// (plan 960/980): when a `git commit` hits the transient index-write, git has ALREADY created the
// commit object + moved HEAD before the index write failed, so gitWithLockRetry's retry finds nothing
// staged and throws "nothing to commit". A caller (record-marker-cli) tolerates that ONLY when HEAD's
// subject matches the commit it intended — NEVER a bare "nothing to commit" (a no-op or a foreign
// commit could produce that too). `message`'s first line IS the commit subject. Conservative: any
// failure reading HEAD, or an empty subject, → false → the caller rethrows (the safe direction).
// This is the coord-git analogue of done-worktree's closeOutCommitAtHead (which keyed on a subject
// PREFIX because its message has an interpolated tail; here we match the full subject line exactly).
export function commitSubjectAtHead(mainDir, message) {
  try {
    const subject = String(message).split('\n')[0].trim();
    if (!subject) return false;
    const head = git(mainDir, ['log', '-1', '--format=%s']).trim();
    return head === subject;
  } catch {
    return false;
  }
}

// F-003 (plan 1312): read the AUTHORITATIVE copy of a tracked file from origin/master
// (best-effort fetch first), falling back to the local working-tree copy when offline or
// the ref/path is unreadable. Generalizes board.mjs's plan-989 readBoardFresh — since coord
// writes are published in object space (plan 5400), MAIN's working-tree copies of the coord docs
// are NOT freshened by them and structurally drift behind origin; any read that judges
// a JUST-PUSHED coord write (drain-run's board-row verify/repath) must use this view, never
// a bare readFileSync of MAIN. Throws only when BOTH reads fail (e.g. the file exists in
// neither place) — callers that tolerate a missing file catch and map to their own sentinel.
// `fetch: false` skips the network round-trip and reads the LOCAL remote-tracking ref — correct
// (and much cheaper) when the caller's own just-completed `git push` already updated
// refs/remotes/origin/master in this same .git (a successful push moves the tracking ref).
export function readTrackedFileFresh(
  mainDir,
  rel,
  fallbackPath,
  { _git = git, fetch = true } = {},
) {
  if (fetch) {
    try {
      gitWithLockRetry(mainDir, ['fetch', '--quiet', 'origin', 'master'], { _git });
    } catch {
      /* offline — the local copy is the best available view */
    }
  }
  try {
    return _git(mainDir, ['show', `origin/master:${rel}`]);
  } catch {
    return readFileSync(fallbackPath, 'utf8');
  }
}

// plan 4087 T2 (S3, ledger: claim-plan-5s-read-cap-kills-acquire-under-machine-load /
// claim-read-5s-cap-vs-2s-baseline-github-latency / claim-plan-read-timeout-trips-under-load).
// The read cap used to be TWO hardcoded 5s constants (this function's own default below, and
// claim-plan.mjs's separate CLAIM_READ_TIMEOUT_MS) plus one hand-rolled bypass
// (heldClaimsMap's own `_git(..., ['ls-remote', ...])` call, which never touched this function
// at all) — three places that could each independently trip under load, none of them informed
// by how slow this box's git/network actually is right now. The ledger's measured GitHub
// baseline is ~2s, so a loaded box trips a bare 5s constant easily.
//
// This derives ONE shared cap instead: the coord-op journal's own recent p95 (the same
// journal T0's coord-op-stats.mjs already parses — reused here, not re-parsed a second way),
// bounded to [DERIVED_READ_TIMEOUT_FLOOR_MS, DERIVED_READ_TIMEOUT_CEILING_MS]. 5000 is kept
// ONLY as the floor for an empty/unreadable journal (a fresh checkout, or an offline probe) —
// it is not a second hardcoded default; every other read shares this exact value.
// Memoised per `dir` (like `_identityFallbackCache` above) so a hot caller does not re-parse
// the journal on every read, and so a test using a fresh temp repo per case never sees another
// test's cached value.
//
// plan 4087 T4 review fixes (keys 3qw0gd/1mtmw9g/tgj7vi/sfxu5y):
//  - BASIS (3qw0gd): reads `summary.p95DoneMs`, not `summary.p95Ms`. `p95Ms` deliberately mixes
//    in `error`- and `release`-closed windows (coord-op-stats.mjs's own header explains why, for
//    its operator-facing report) — neither represents a HEALTHY full round trip, so lumping them
//    in is the wrong population for "how long does the read actually being timed take when it
//    succeeds". `p95DoneMs` (done-closes only) is the closest thing this journal offers to that
//    question; there is no separately-journaled "read" tool to scope to instead — only
//    historical write-lock windows were journaled, so tool-scoping is not available for those samples.
//  - TTL (1mtmw9g): the cache now expires after DERIVED_READ_TIMEOUT_CACHE_MAX_AGE_MS instead of
//    living for the rest of the process. A long-running drain/orchestrate session can run for
//    hours, during which the box's actual load changes — a forever-cache keeps returning whatever
//    the FIRST call in the process happened to measure. Re-deriving costs one journal read+fold,
//    which the TTL keeps rare (default 5 minutes) while still serving the hot-caller case the
//    memoisation exists for (many reads in a short burst all sharing one derivation).
//  - ARCHIVES (tgj7vi/sfxu5y): `_readCoordOpJournal` reads the live journal PLUS its daily
//    archives (`rotateCoordOpJournal` writes them beside it), rather than `readCoordOpJournal`
//    (live file only) — a derivation taken right after a rotation used to silently lose whatever
//    history the rotation just moved out.
//  - BOUNDED ARCHIVE WINDOW (round-2 review, efficiency): archives accumulate forever — rotation
//    only ever ADDS a dated sibling, never deletes one — so reading the WHOLE archive history on
//    every cache miss (every DERIVED_READ_TIMEOUT_CACHE_MAX_AGE_MS, i.e. forever, for the lifetime
//    of the checkout) is a cost that grows without bound while the number this derivation actually
//    needs is a RECENT p95, not a lifetime one.
//  - SAMPLE-SIZE BOUND, not a fixed day count (round-3 review, key 270fdc/1ec367/altitude): a
//    fixed "last N days" window can hand this an empty or thin sample on a sparse day, or right
//    after a fresh rotation — exactly when a stable p95 matters most. Instead, `_readCoordOpJournal`
//    grows the window one archive at a time, NEWEST first, until the sample is big enough (chosen
//    as the smallest sample this derivation's own quantile() — nearest-rank over p95 — stops being
//    dominated by any single outlier: below it, one slow op can swing p95 more than reading one more
//    archive would cost to avoid) or the archive history runs out — so the read cost stays
//    proportional to what's actually needed instead of a guessed day count. The floor/ceiling clamp
//    below is still the fallback for a checkout whose FULL history is still thinner than that (a
//    fresh checkout, or one that has never rotated) — sample-size bounding narrows the read, it
//    never replaces that clamp. The operator-facing CLI (coord-op-stats.mjs's own `main()`) is
//    UNAFFECTED — a human asking for the full report still gets the full archive history; only this
//    internal, frequently-re-derived read is windowed.
//  - USABLE SAMPLES ONLY, EACH ARCHIVE READ ONCE (round-4 review, keys d54f6a/12e2ce/c20dbe): the
//    growth loop used to (a) stop once `closedBy.done` — every `done`-reason close, including one
//    whose start/close timestamps didn't parse and so never entered the duration sample at all —
//    reached the minimum, which could declare victory on a window with FEWER usable durations than
//    the minimum actually calls for; and (b) grow by re-calling `collectJournalEntries` with an
//    ever-larger `maxArchives`, which re-reads every archive already in the window again from disk
//    on every step. Fixed on both axes below: the stopping condition is `doneSampleCount` (the
//    ACTUAL size of the duration sample p95 is computed over — see computeCoordOpStats), and each
//    archive's raw text is read from disk exactly once, the moment it is first pulled into the
//    window, never again on a later growth step.
const DERIVED_READ_TIMEOUT_FLOOR_MS = 5000;
const DERIVED_READ_TIMEOUT_CEILING_MS = 30000;
const DERIVED_READ_TIMEOUT_CACHE_MAX_AGE_MS = 5 * 60 * 1000;
const DERIVED_READ_TIMEOUT_MIN_SAMPLE = 30;
const _derivedReadTimeoutCache = new Map();
// Exported — with injectable seams, same pattern as derivedReadTimeoutMs below — so the
// newest-first, sample-size-bounded growth (round-3 review, keys 270fdc/1ec367/altitude) is
// itself directly testable, not only observable through derivedReadTimeoutMs's own seams (which
// bypass this function entirely by overriding `_readCoordOpJournal`).
export function readCoordOpJournalForStats(
  mainDir,
  {
    _listArchiveJournalPaths = listArchiveJournalPaths,
    _readFileSync = readFileSync,
    _computeCoordOpStats = computeCoordOpStats,
    _parseJournalText = parseJournalText,
  } = {},
) {
  const journalPath = coordOpJournalPath(mainDir);
  const readLines = (p) => {
    try {
      return _readFileSync(p, 'utf8').split('\n').filter(Boolean);
    } catch {
      return []; // missing/unreadable — degrade to empty, never throw into a read
    }
  };
  const archivePaths = _listArchiveJournalPaths(journalPath); // oldest-first
  const liveLines = readLines(journalPath); // read once, reused by every growth step below

  const usableSampleCount = (lines) =>
    _computeCoordOpStats(_parseJournalText(lines.join('\n')).entries).summary.doneSampleCount;

  // Grow the window one archive at a time, NEWEST first, so each archive's file is read from disk
  // exactly once regardless of how many growth steps it takes to satisfy the minimum — unlike
  // re-calling collectJournalEntries({ maxArchives }) with an ever-larger count, which re-reads the
  // whole window again on every step. `windowLines` stays oldest-first (archives are pulled in
  // newest-first but PREPENDED), matching collectJournalEntries's own chronological order.
  let windowLines = liveLines;
  let pulled = 0;
  while (
    pulled < archivePaths.length &&
    usableSampleCount(windowLines) < DERIVED_READ_TIMEOUT_MIN_SAMPLE
  ) {
    pulled += 1;
    windowLines = [...readLines(archivePaths[archivePaths.length - pulled]), ...windowLines];
  }
  return _parseJournalText(windowLines.join('\n')).entries;
}
export function derivedReadTimeoutMs(
  dir,
  {
    _readCoordOpJournal = readCoordOpJournalForStats,
    _computeCoordOpStats = computeCoordOpStats,
    _now = () => Date.now(),
  } = {},
) {
  const nowMs = _now();
  const cached = _derivedReadTimeoutCache.get(dir);
  if (cached && nowMs - cached.computedAtMs < DERIVED_READ_TIMEOUT_CACHE_MAX_AGE_MS) {
    return cached.value;
  }
  let p95 = null;
  let samples = 0;
  try {
    const { summary } = _computeCoordOpStats(_readCoordOpJournal(dir));
    p95 = summary.p95DoneMs;
    samples = Number.isFinite(summary.doneSampleCount) ? summary.doneSampleCount : 0;
  } catch {
    p95 = null; // an unreadable/corrupt journal: no measurement, never throws into a read
  }
  // No measurement, or too thin a one, means we do NOT KNOW how slow this box is -- so the answer is
  // the generous CEILING, never the floor. Defaulting to the floor re-created the exact 5 s cap this
  // plan exists to retire: a fresh checkout, or a test fixture with no journal, got 5 s and tripped
  // under load (caught by this plan's own land battery, next-plan-id.test.mjs, 2026-09-23). The
  // floor only ever bounds a REAL, well-sampled p95 from below.
  const measured = Number.isFinite(p95) && samples >= DERIVED_READ_TIMEOUT_MIN_SAMPLE;
  const derived = measured
    ? Math.min(DERIVED_READ_TIMEOUT_CEILING_MS, Math.max(DERIVED_READ_TIMEOUT_FLOOR_MS, p95))
    : DERIVED_READ_TIMEOUT_CEILING_MS;
  _derivedReadTimeoutCache.set(dir, { value: derived, computedAtMs: nowMs });
  return derived;
}

// plan 1475 (item 3): the ONE timed `git ls-remote origin <ref>` every refs/claims consumer
// shares — reconcile-board's fetchClaimsMap, post-checkout-claim-guard's claimRefExists, and
// sweep-acquire-residue's hasClaimRef each hand-rolled an identical 5s-capped ls-remote (plan
// 1398 item 7 spread the timeout to all three; this folds the three copies into one). The cap
// makes an unreachable/offline origin fail fast instead of hanging on the OS-level TCP/DNS
// timeout — load-bearing for the two that run inside a SYNCHRONOUS git hook / automated heal
// sweep. Returns raw `git ls-remote` stdout; each caller keeps its own `.trim()`/parse (a glob
// ref yields multiple lines, an exact ref zero-or-one). `_git` is the test seam threaded through
// so the timeout wiring stays unit-testable without spawning a real git process. `timeout`
// defaults to the DERIVED cap (plan 4087 T2) rather than a bare constant — see
// derivedReadTimeoutMs's own header for the full mechanism.
// plan 5899 S2: the git runner behind lsRemoteTimed. Same env composition as gitRaw, but stdout
// and stderr go to temp FILES, never pipes: with pipes a surviving transport grandchild
// (git-remote-https) holds the pipe open and a synchronous spawn waits for it past the cap
// (measured 16.2 s against a 5 s cap on Windows). With files the spawn returns as soon as git
// itself is dead. Synchronous by construction, like every caller. Throws the same Error shape
// execFileSync does ({ status, stdout, stderr }) on a non-zero exit, and { code: 'ETIMEDOUT',
// pid } on the cap, which lsRemoteTimed's caller reaps.
function gitToFiles(mainDir, args, opts = {}) {
  const { env, timeout, ...rest } = opts;
  const base = join(
    tmpdir(),
    `coord-lsrt-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  const outPath = `${base}.out`;
  const errPath = `${base}.err`;
  let outFd;
  let errFd;
  try {
    outFd = openSync(outPath, 'w');
    errFd = openSync(errPath, 'w');
    const res = spawnSync('git', ['-C', mainDir, ...args], {
      ...rest,
      stdio: ['ignore', outFd, errFd],
      timeout: landSyncTimeout(timeout),
      killSignal: 'SIGKILL',
      windowsHide: true,
      env: childEnv(
        gitRepoIsolatedEnv({
          ...stripInheritedRepoSelectors(env ?? {}),
          ...GIT_NONINTERACTIVE_ENV,
        }),
      ),
    });
    closeSync(outFd);
    closeSync(errFd);
    outFd = errFd = undefined;
    const stdout = readFileSync(outPath, 'utf8');
    const stderr = readFileSync(errPath, 'utf8');
    if (res.error) {
      const e = Object.assign(res.error, { pid: res.pid, stdout, stderr });
      throw e;
    }
    if (res.status !== 0) {
      throw Object.assign(new Error(`Command failed: git ${args.join(' ')}\n${stderr}`), {
        status: res.status,
        signal: res.signal,
        pid: res.pid,
        stdout,
        stderr,
      });
    }
    return stdout;
  } finally {
    for (const fd of [outFd, errFd]) {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          /* already closed */
        }
      }
    }
    for (const f of [outPath, errPath]) {
      try {
        unlinkSync(f);
      } catch {
        /* never created or already gone */
      }
    }
  }
}

export function lsRemoteTimed(
  dir,
  ref,
  { _git = gitToFiles, timeout = derivedReadTimeoutMs(dir) } = {},
) {
  // plan 3756: `ref` may be an ARRAY of patterns. Claim refs now live in two namespaces at
  // once (the branch-shaped one and the retired `refs/claims/*` still held by pre-flip
  // sessions), so a claim reader that queries only one of them is wrong — and querying them
  // in two calls would double the round trips on the hottest read in the spine. `git
  // ls-remote` takes any number of patterns natively. A plain string is unchanged.
  const refs = Array.isArray(ref) ? ref : [ref];
  // plan 5899 S2: the cap is real because gitToFiles redirects stdio to temp files and Node's
  // timeout SIGKILLs git, so a transport grandchild holding stderr cannot stall the return. The
  // ETIMEDOUT error is rethrown as is (callers treat it as transient).
  return _git(dir, ['ls-remote', 'origin', ...refs], { timeout });
}

// plan 1452/1475 (item 2): `git mv` does NOT create the destination's parent directory, and git
// cannot track an empty dir — so a status lane that has never held a file (a fresh sibling's
// archive/, ready/, or a heartbeat's first waiting-date/) is simply absent from the checkout
// until the first file lands there, and the `git mv` fatals "destination directory does not
// exist". mkdir the parent first (recursive → a no-op once it exists). Plan 1452 landed this as
// near-identical call-site copies; this is the ONE definition they now route through (the land
// close-out today). INVARIANT (plan 1452): the dir is resolved against `mainDir` — the SAME tree
// the mv runs in (done-worktree's ephemeral worktree via COORD_MAIN_DIR) — never the wrong
// checkout. Callers pass the exact destination they hand to `git mv`.
export function ensureMvDestDir(mainDir, dest) {
  const destAbs = isAbsolute(dest) ? dest : resolve(mainDir, dest);
  mkdirSync(dirname(destAbs), { recursive: true });
}

// plan 1184: after an archive operation, remove any untracked same-basename copy
// that remained in a non-archive plan subfolder. The auto-heal Stop-hook would
// otherwise re-track it on the next session end, restarting the archive-consistency
// wedge cycle. Uses gitWithLockRetry so a Windows Git-for-Windows fork() crash
// (leaving a stale index.lock) is retried rather than silently swallowing the error.
// Non-fatal: a git failure or a stubborn rm is caught and the caller proceeds.
// `_gitWithLockRetry` is a test seam (the real gitWithLockRetry by default) so unit
// tests can verify the retry path is wired, not bare execFileSync/run().
const PLANS_DIR = 'docs/superpowers/plans/';
const PLANS_ARCHIVE_DIR = 'docs/superpowers/plans/archive/';
export function deleteStaleArchiveDups(
  mainDir,
  base,
  { _gitWithLockRetry: glr = gitWithLockRetry } = {},
) {
  if (!base) return;
  try {
    const untrackedPlanFiles = glr(mainDir, [
      'ls-files',
      '--others',
      '--exclude-standard',
      '--',
      PLANS_DIR,
    ])
      .split('\n')
      .filter(Boolean);
    for (const rel of untrackedPlanFiles) {
      const normRel = rel.replace(/\\/g, '/');
      if (!normRel.startsWith(PLANS_ARCHIVE_DIR) && normRel.split('/').pop() === base) {
        try {
          rmSync(resolve(mainDir, rel), { force: true });
        } catch (e) {
          // plan 1184: force:true only suppresses ENOENT; EPERM/EBUSY (Windows AV or deny-delete
          // share mode) still throws. Log so the operator can diagnose — never silently swallow.
          console.error(
            `[coord-git] deleteStaleArchiveDups: rm ${rel} failed (non-fatal, stale dup may remain): ${e.code ?? e.message}`,
          );
        }
      }
    }
  } catch (e) {
    // plan 1184: log misconfiguration (wrong mainDir, detached worktree, etc.) so the operator
    // can diagnose. The non-fatal contract must hold — we're inside a close-out call chain.
    console.error(
      `[coord-git] deleteStaleArchiveDups: ls-files failed, stale dup may remain: ${e.message}`,
    );
  }
}

export function resolveMain({ assertMaster = true } = {}) {
  // plan 971: an explicit override. done-worktree runs its POST-MERGE bookkeeping
  // (board/queue/mint coordWrites) against an EPHEMERAL detached worktree cut off
  // origin/master, so foreign dirt on the shared main checkout can never block a land.
  // It points each coord subprocess at that worktree via COORD_MAIN_DIR. The override is
  // a deliberate trust signal from the spine, so we skip the on-master assert below (the
  // finish worktree is detached HEAD, never on a `master` branch). UNSET in every other
  // caller → the porcelain resolution + master guard are exactly as before.
  const override = process.env.COORD_MAIN_DIR;
  if (override) return override;
  let out;
  try {
    out = execFileSync('git', ['worktree', 'list', '--porcelain'], {
      encoding: 'utf8',
      maxBuffer: GIT_MAXBUFFER, // plan 850: many live worktrees can grow the porcelain past 1MB
      // plan 4087 T5: this call carries no `-C` at all, so it resolves the repo from `cwd` alone —
      // an ambient GIT_DIR is exactly as able to hijack it as it is gitRaw's `-C mainDir` above.
      // gitRepoIsolatedEnv() strips the repo-selector set; spawnEnv()'s CHILD_ENV_STRIP is empty
      // of git vars and dropped none.
      env: gitRepoIsolatedEnv(),
    });
  } catch (e) {
    // plan 1771: this is the FIRST git command most coord tools run, so a NUL-filled
    // `.git/config` dies right here with `fatal: bad config line 1` — annotate it with the
    // heal pointer instead of letting the raw confusion surface.
    throw annotateMetadataCorruption(e);
  }
  const first = out.split('\n').find((l) => l.startsWith('worktree '));
  if (!first) throw new Error('coord-git: cannot resolve main worktree');
  const dir = first.slice('worktree '.length).trim();
  // MAIN is intentionally detached. Keep rejecting unrelated named branches; heal-main
  // can opt out while diagnosing those states without modifying their work.
  if (assertMaster) {
    const branch = git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
    if (branch !== 'master' && branch !== 'HEAD')
      throw new Error(
        `coord-git: main worktree is on "${branch}", expected the detached mirror — refusing to mutate.`,
      );
  }
  return dir;
}

// plan 1663 (review delta [1]): THE parse for an env-tunable staleness threshold — shared by
// WORKTREE_LOCK_STALE_MS below and land-lib's LAND_REGISTRATION_STALE_MS so a hardening fix
// can never land in one copy and not the other. Honours an explicit value INCLUDING 0
// (`Number(x) || fallback` would coerce a deliberate 0 to the fallback); falls back when
// unset/blank/NaN AND when whitespace-coerced or negative (Number(' ')===0 and Number('-1')
// are both finite — either would silently arm immediate clearing of possibly-live artifacts).
export function parseStaleMsEnv(raw, fallbackMs) {
  const v = (raw ?? '').trim();
  const n = Number(v);
  return v !== '' && Number.isFinite(n) && n >= 0 ? n : fallbackMs;
}

// plan 1286: the ONE parse of the worktree-lock staleness gate (env-tunable; a worktree's
// index is private, so a few seconds idle already proves orphaned — vs the shared index's
// 30 s STALE_LOCK_MS). Shared by clear-stale-worktree-lock.mjs, heal-main.mjs, and the sweep
// below so the three can never desync on the threshold semantics.
export const WORKTREE_LOCK_STALE_MS = parseStaleMsEnv(process.env.WORKTREE_LOCK_STALE_MS, 3_000);

// True iff `ancestor` is an ancestor of (or equal to) `ref` in `dir` — the shared boolean
// wrapper over `git merge-base --is-ancestor` shared by mirror and stale-file readers.
export function isAncestorRef(dir, ancestor, ref, { env, _git = git } = {}) {
  try {
    _git(dir, ['merge-base', '--is-ancestor', ancestor, ref], { env });
    return true;
  } catch {
    return false;
  }
}

// A dead seed is an execution branch marker that never acquired a commit of its own — a session
// that was staked and then died before its first commit. Six hours of emptiness used to be taken
// as proof of that, on the premise that "every drain routine pushes after every commit". Plan 3619
// proved that premise FALSE: a drain whose pushes are being rejected by the pre-push gate holds
// real commits in its sandbox and produces the exact origin state of zero (the 2026-09-01 plan-3595
// stall — 4 finished commits held ~3.5h behind a failing scripts-battery gate). Since declaring a
// dead seed FREES the plan for a second drain to redo the work, that misreading is expensive in
// both directions. The age test below is therefore no longer the only evidence: a live drain that
// cannot push its work can still publish a heartbeat on the gate-exempt status channel
// (scripts/drain-status.mjs), and a fresh heartbeat suspends this clock. This is deliberately one
// named constant, not an environment knob.
export const DEAD_SEED_MIN_AGE_MS = 6 * 60 * 60 * 1000; // 6h

// Prove that an execution-branch tip is both empty and old enough to be a dead seed. The
// ancestry-path contains exactly commits descended from the tip AND ancestral to master, so
// its minimum committer time bounds when the marker could have been staked regardless of
// merge shape. A first-parent walk could reach the root after a history rewrite and call a
// fresh marker ancient.
//
// A stale local origin/master is conservative: its ancestors remain ancestors of the real
// head, while an unknown tip is kept. This predicate must not fetch; staleness can only keep
// blocking, never discard a branch less safely.
//
// `statusHeartbeatMs` (plan 3619) is the epoch-ms of the newest heartbeat this marker's drain
// published on the status channel, or null when it published none — the caller reads it (see
// scripts/drain-status.mjs § readDrainStatuses) and passes it in, so this predicate stays pure and
// still never fetches. A heartbeat FRESHER than the dead-seed threshold answers the question the
// age test is only guessing at — a live session is holding work it cannot push — so it short-
// circuits to `status-heartbeat` before any age reasoning. A STALE heartbeat is deliberately NOT a
// veto: it falls through to the ordinary test, so an abandoned status branch left behind by a dead
// sandbox cannot pin a plan out of selection forever. Absent, unparsable, or garbage status
// degrades to null upstream, i.e. to the pre-3619 behaviour exactly.
//
// `onMasterTips` (plan 6155) is an optional Set of lower-case commit ids already known to be on
// origin/master, computed for many tips at once by `tipsOnMasterSet` below. When it is given, it
// replaces the one `merge-base --is-ancestor` call per tip (about a second each on a crowded object
// store, 60 tips per drain check on 2026-11-14); a tip missing from the set is "carries-work", the
// same answer the per-tip call gives for an off-master or missing tip. Absent, the per-tip call
// runs, and in a partial clone that call downloads a commit the box lacks: a caller without a set
// may only pass commits the box holds (plan 8561).
//
// `descendantTimes` (plan 9479) is an optional Map from `oldestDescendantTimes` below. It answers
// both questions, membership and age, so no git call runs for the tip at all. A tip missing from the
// Map is "carries-work"; `Infinity` (nothing on master descends from it) is "age-unknown", and any
// value that is not a number is "git-error".
export function deadSeedVerdict(
  dir,
  tipSha,
  {
    nowMs = Date.now(),
    _git = git,
    env,
    statusHeartbeatMs = null,
    onMasterTips = null,
    descendantTimes = null,
  } = {},
) {
  try {
    if (Number.isFinite(statusHeartbeatMs)) {
      const heartbeatAgeMs = nowMs - statusHeartbeatMs;
      if (heartbeatAgeMs >= 0 && heartbeatAgeMs < DEAD_SEED_MIN_AGE_MS) {
        return { dead: false, ageMs: heartbeatAgeMs, reason: 'status-heartbeat' };
      }
    }
    if (descendantTimes instanceof Map) {
      const id = String(tipSha).toLowerCase();
      if (!descendantTimes.has(id)) return { dead: false, ageMs: null, reason: 'carries-work' };
      const oldest = descendantTimes.get(id);
      if (typeof oldest !== 'number' || Number.isNaN(oldest)) {
        return { dead: false, ageMs: null, reason: 'git-error' };
      }
      return ageVerdict(oldest, nowMs);
    }
    if (onMasterTips instanceof Set) {
      if (!onMasterTips.has(String(tipSha).toLowerCase())) {
        return { dead: false, ageMs: null, reason: 'carries-work' };
      }
    } else {
      try {
        _git(dir, ['merge-base', '--is-ancestor', tipSha, 'origin/master'], { env });
      } catch {
        // This seam conflates exit 1 (carries work) with bad/missing objects and Git failures.
        // Fail toward keeping the branch in every case.
        return { dead: false, ageMs: null, reason: 'carries-work' };
      }
    }

    let out;
    try {
      out = _git(dir, ['log', '--ancestry-path', '--format=%ct', `${tipSha}..origin/master`], {
        env,
      });
    } catch {
      return { dead: false, ageMs: null, reason: 'git-error' };
    }

    let minCt = Infinity;
    for (const rawLine of out.split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;
      const ct = Number(line);
      if (Number.isFinite(ct) && ct < minCt) minCt = ct;
    }
    return ageVerdict(minCt, nowMs);
  } catch {
    return { dead: false, ageMs: null, reason: 'git-error' };
  }
}

// The age half of `deadSeedVerdict`: `minCt` is the oldest committer time (epoch seconds) among the
// commits on master that descend from the tip, `Infinity` when there is none.
function ageVerdict(minCt, nowMs) {
  if (!Number.isFinite(minCt)) return { dead: false, ageMs: null, reason: 'age-unknown' };
  const ageMs = nowMs - minCt * 1000;
  if (ageMs >= DEAD_SEED_MIN_AGE_MS) return { dead: true, ageMs, reason: 'dead' };
  return { dead: false, ageMs, reason: 'fresh' };
}

// plans 6155, 8561: answer "is this tip already on origin/master?" for many tips with one git call.
// Returns the Set (lower-case ids) of the tips that ARE on origin/master, for `deadSeedVerdict`'s
// `onMasterTips` option.
//
// It reads master's own commit list and never hands git a wanted id. In a partial clone (every
// cloud box after the checkout preflight) git fetches a commit it is asked about and lacks, and
// that fetch brings the whole history: one to two minutes for each branch pushed since the last
// fetch. A tip the box lacks is simply not in the list, so it reads "carries work".
//
// It never fetches. It THROWS on any git failure (including a missing origin/master), and the
// caller must then treat every tip as carrying work, never as "dead".
export function tipsOnMasterSet(dir, tipShas, { _git = git, env } = {}) {
  const wanted = fullCommitIds(tipShas);
  if (wanted.size === 0) return new Set();
  const out = String(_git(dir, ['rev-list', 'origin/master'], { env }));
  return new Set(out.split('\n').filter((id) => wanted.has(id)));
}

const fullCommitIds = (shas) =>
  new Set(
    [...shas]
      .map((s) => String(s ?? '').toLowerCase())
      .filter((s) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(s)),
  );

// plan 9479: for many tips at once, "is it on master, and how old is the oldest commit on master
// that descends from it?", from ONE read of master's history. Returns a Map (lower-case ids) of the
// tips that are in `masterSha`'s history to that oldest committer time in epoch seconds, `Infinity`
// when nothing descends from the tip (master's own tip). It is the minimum of what
// `git log --ancestry-path --format=%ct <tip>..<masterSha>` prints, which cost one log per tip
// (18 s for 13 tips on the operator's machine, 2026-12-30).
//
// The order is worked out here, children before parents. Git is not asked for one (a full
// `--topo-order` read took over a minute there), and commit dates never decide it: they can run
// backwards. Every parent of a merge gets its child's answer, so exactly the strict descendants
// count.
//
// Like `tipsOnMasterSet` it never names a wanted tip to git and never fetches; a caller on a
// partial clone passes an offline `env` too. It THROWS on a git failure and on a graph that is not
// complete, and the caller must then treat every tip as carrying work.
export function oldestDescendantTimes(dir, masterSha, tipShas, { _git = git, env } = {}) {
  const wanted = fullCommitIds(tipShas);
  if (wanted.size === 0) return new Map();
  const out = String(_git(dir, ['rev-list', '--timestamp', '--parents', masterSha], { env }));
  const indexOf = new Map(); // commit id -> its place in the three lists below
  const times = [];
  const parentsOf = [];
  for (const line of out.split('\n')) {
    if (!line) continue;
    const [time, id, ...parents] = line.split(' ');
    if (!/^-?\d+$/.test(time) || !id || indexOf.has(id)) {
      throw new Error(`unreadable history line: ${line.slice(0, 120)}`);
    }
    indexOf.set(id, times.length);
    times.push(Number(time));
    parentsOf.push(parents);
  }
  const master = indexOf.get(String(masterSha).toLowerCase());
  if (master === undefined) throw new Error(`the history of ${masterSha} does not hold it`);

  const childrenLeft = new Uint32Array(times.length);
  for (const parents of parentsOf) {
    for (let i = 0; i < parents.length; i++) {
      const parent = indexOf.get(parents[i]);
      if (parent === undefined) throw new Error(`the history lacks the parent ${parents[i]}`);
      parents[i] = parent;
      childrenLeft[parent]++;
    }
  }
  // Everything git listed is reachable from master, so master is the only commit with no child.
  const oldest = new Float64Array(times.length).fill(Infinity);
  const ready = [master];
  let done = 0;
  while (ready.length) {
    const at = ready.pop();
    done++;
    const answer = Math.min(times[at], oldest[at]);
    for (const parent of parentsOf[at]) {
      if (answer < oldest[parent]) oldest[parent] = answer;
      if (--childrenLeft[parent] === 0) ready.push(parent);
    }
  }
  if (done !== times.length) {
    throw new Error(`the history is not one graph: ${done} of ${times.length} commits reached`);
  }
  const answers = new Map();
  for (const id of wanted) if (indexOf.has(id)) answers.set(id, oldest[indexOf.get(id)]);
  return answers;
}

// plan 8561: can this checkout read commit `id`? Use it wherever ONE commit the box may lack has
// to be looked at. In a partial clone a plain lookup makes git download the whole history, so the
// commit is fetched by its id first: a named fetch tells the server what the box has, and only the
// missing part comes (nothing, for a commit already here). Every other clone gets the plain lookup,
// which never fetches, and so does a shortened id, which no server can be asked for.
// Returns true or false and never throws.
export function commitAvailable(dir, id, { _git = git, env } = {}) {
  const opts = { env, stdio: ['ignore', 'pipe', 'ignore'] };
  const ask = (args) => {
    try {
      return String(_git(dir, args, opts) ?? '').trim();
    } catch {
      return null;
    }
  };
  if (
    /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(id) &&
    ask(['config', '--get', 'remote.origin.promisor']) === 'true'
  ) {
    const fetchById = ['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', 'origin', id];
    return ask(fetchById) !== null;
  }
  return ask(['cat-file', '-e', `${id}^{commit}`]) !== null;
}

// plan 1663 (review): THE one resolution of the linked-worktree ADMIN root
// (`<git-common-dir>/worktrees`) — shared by sweepWorktreeIndexLocks below and land-lib's
// registration probes (registrationAdminDirFor), which was about to become the third inline
// copy of this walk. Throws on failure (not a repo / git missing); callers wrap.
// (clear-stale-worktree-lock.mjs keeps its own `--git-dir`+`--git-common-dir` resolve on
// purpose: it needs BOTH dirs for its structural linked-vs-main gate and must not import
// this module eagerly, to preserve its exit-0 guarantee.)
export function worktreeAdminRoot(mainDir) {
  return join(resolveCommonDirPath({ anchor: mainDir }), 'worktrees');
}

// plan 1286 (root cause D): enumerate every LINKED worktree's `.git/worktrees/<n>/index.lock`
// under the shared common dir and clear the provably-stale ones — the sweep
// clear-stale-worktree-lock.mjs could not do when invoked FROM the main checkout (its
// structural gate made that a silent no-op, which is what pushed a session to a blind manual
// delete during the 2026-07-02 incident). The shared MAIN `.git/index.lock` is deliberately
// NOT touched here (different contention class — heal-main clears it separately under the
// 30 s STALE_LOCK_MS gate). Returns one entry per lock found: { lockPath, ageMs, removed,
// deleteFailed, outcome } (removed=false ⇒ spared as fresh, dry, or the delete itself failed —
// check `deleteFailed` to tell a genuinely-failed delete apart from a merely-fresh lock; plan
// 4087 T4-C — existing consumers that only read `removed`/`ageMs`/`lockPath` are unaffected,
// this is an additive field). `outcome` (plan 4087 round-3 review, key b14495) carries
// `clearStaleIndexLockDetailed`'s own verdict — 'fresh' (idle < staleMs, never attempted),
// 'dry-stale' (idle >= staleMs, empty and without live evidence, but `dry` skips deletion), or, when a clear was actually
// attempted, whatever that attempt returned ('removed' / 'absent' / 'delete-failed';
// 'unresolvable' cannot occur here — `lockPath` is always passed in, never re-resolved) — so a
// caller can report the REAL reason a lock was left uncleared without re-probing the
// filesystem itself, which only re-opens the exact race this field exists to close. Never
// throws.
export function sweepWorktreeIndexLocks(
  mainDir,
  { staleMs = WORKTREE_LOCK_STALE_MS, dry = false, probe } = {},
) {
  const results = [];
  let wtRoot;
  try {
    wtRoot = worktreeAdminRoot(mainDir);
  } catch {
    return results;
  }
  let names = [];
  try {
    names = readdirSync(wtRoot);
  } catch {
    return results; // no linked worktrees
  }
  // Scope one conservative liveness result to every candidate, including external checkouts.
  const processProbe = probe || defaultGitProcessProbe();
  let probed = false;
  let evidence;
  const onceProbe = () => {
    if (!probed) {
      probed = true;
      try {
        evidence = processProbe({
          dir: mainDir,
          lockPaths: names.map((name) => join(wtRoot, name, 'index.lock')),
        });
      } catch {
        /* no evidence: retain idle rule */
      }
    }
    return evidence;
  };
  for (const name of names) {
    const lockPath = join(wtRoot, name, 'index.lock');
    let st;
    try {
      st = statSync(lockPath);
    } catch {
      continue; // no lock for this worktree
    }
    const ageMs = Date.now() - st.mtimeMs;
    let reason;
    let removed = false;
    let deleteFailed = false;
    let outcome = ageMs < staleMs ? 'fresh' : 'dry-stale';
    if (ageMs >= staleMs) {
      const detail = clearStaleIndexLockDetailed(mainDir, {
        staleMs,
        lockPath,
        probe: onceProbe,
        dry,
      });
      reason = detail.reason;
      removed = detail.removed;
      deleteFailed = detail.outcome === 'delete-failed';
      outcome = detail.outcome;
    }
    results.push({
      lockPath,
      ageMs,
      removed,
      deleteFailed,
      outcome,
      ...(reason ? { reason } : {}),
    });
  }
  return results;
}

// plan 971: the push refspec for a coord-doc write. On the shared main checkout HEAD IS
// the `master` branch, so `master` and `HEAD:master` are equivalent. In done-worktree's
// EPHEMERAL detached finish worktree (resolved via COORD_MAIN_DIR) HEAD is DETACHED, so a
// bare `push origin master` would push the shared LOCAL master ref (stale, not our commit)
// — we must name the source explicitly as `HEAD:master`. Detected via `symbolic-ref -q HEAD`
// (exits non-zero when detached). Behaviour-preserving on the main checkout (returns 'master').
// plan 4136 review (e7126c): `_git` lets a caller with an injected git seam keep this probe
// inside it, so a fake-git test never spawns a real `git symbolic-ref` child.
export function masterPushSpec(mainDir, env, { _git = git } = {}) {
  try {
    _git(mainDir, ['symbolic-ref', '-q', 'HEAD'], { env });
    return 'master';
  } catch {
    return 'HEAD:master';
  }
}

// ── coord writes and the shared MAIN working tree ─────────────────────────────────────────────
// History: plan 989 moved coord writes out of the shared MAIN checkout into a DISPOSABLE coord
// checkout (`.claude/coord-worktree`, reset to origin/master at the start of every op) serialized
// by a coord-write lock, because a shared mutable tree caused write contention, foreign-dirt
// refusals and half-pushed residue. Plan 5400 retired that checkout: coordWrite builds its commit
// in object space (publishToRef) and never touches a working tree, an index or a lock.

// The path of the retired disposable coord checkout (plan 989). Nothing creates it since plan
// 5400; heal-main's hung-child probe still names it so a leftover process there is reported.
export function coordCheckoutPath(mainDir) {
  return resolve(mainDir, '.claude', 'coord-worktree');
}

// -- the coord write cone (plan 3802, plan 4071) ---------------------------------------------
// History: plan 3802 cut the disposable coord checkout SPARSE, excluding the two large application
// trees (`backend/`, `frontend/`) that no coord write touches. The exclude list lives in
// coord.config.json's `coordCheckoutExcludedTopLevel` key (plan 4071; core default `[]`, vetapp
// `["backend", "frontend"]`). With the checkout gone the list still states the policy:
// coordination writes are for coordination documents, so coordWrite refuses a path under an
// excluded top-level directory (assertCoordPathInCone). coordWrite reads only that key
// (coordConeExcludes), so an unrelated malformed config field never aborts a publish, while an
// unreadable config or a malformed cone key refuses the write.

// plan 3956: the plan-worktree cone. A plan worktree keeps everything EXCEPT these paths, which are
// nested (not top-level) directories -- see sparseConeDirs for how a nested exclude becomes a cone.
// The configured job-output root was 93,095 of the repo's 131,025 tracked files (71%, 4.1 GB on
// disk per worktree) and no plan outside the Pipe/DQ/seed-write classes reads its STORES from the
// working tree -- those classes stay dense by rule (cut-worktree.mjs planWorktreeMode). The
// exclude is the six heavy stores under it, NOT the folder itself: its 22 top-level files are
// small CONTRACTS that code reads at IMPORT time from the tree -- `plausibility-bands.json`
// (the price trust gate), `pricelist-scope.json`, `page-attribution.json` ... -- and cone mode
// materialises an ancestor's own files whenever any child directory is included, so keeping the
// small siblings (`rulings/`, `consensus/`, `every-row-read/`, ...) on disk keeps the contracts
// on disk too. The first six named stores are 87,313 of the 93,095 files (94%) and 3.7 GB of the
// 4.1 GB: `render-store` 66,051 / `batches` 9,190 / `render-archive` 4,179 / `prompt-bench` 3,966 /
// `llm-runs` 2,070 / `render-fingerprints` 1,837 (counts at origin/master 2026-09-12).
// A SEVENTH store joined 2026-09-22 (plan 4110): `page-extractions/` is the extractor’s on-disk
// per-page extraction cache -- like the six above, it is a cache that grows without bound (one
// record per distinct (model, page, prompt-fingerprint) it has ever billed) and no plan outside
// the Pipe/DQ/seed-write classes reads it from the working tree, so it excludes for the same
// reason they do.
// NOT excluded on purpose: `backend/src/data` (the seed: backend tests, the seed gates and
// `_seed_io` read it, and at 7,446 files / 167 MB it is not where the cost is), and the
// plans / handoff trees (coord tooling and done-worktree read them from the worktree).
//
// plan 4071 T2: like the coord cone list above, this is no longer a module-load constant --
// it is coord.config.json's `planWorktreeExcludedPaths` key (core default `[]`: a config-less
// repo's plan worktrees are cut DENSE, no cone; vetapp's row names the seven stores above).
// Every function here that used to read the module constant (`ensurePlanSparseCheckout`,
// `planNarrowBlockers`, `narrowPlanWorktree`) now takes the list as an `excludes` parameter; the
// CLI entry point that knows the project (`scripts/coord/cut-worktree.mjs`) resolves
// `loadCoordConfig(root).planWorktreeExcludedPaths` once and passes it down.

// Marker for the plan-worktree cone, kept in the worktree's admin dir (a cache of
// "applied for this list", verified against git's own state on every call). Bump when
// coord.config.json's planWorktreeExcludedPaths changes (v1 -> v2 added page-extractions/).
// It is ALSO the positive identity of a
// sparse plan worktree (planWorktreeIsSparse), which is safe because a cone whose marker cannot be
// written is forced dense on the spot -- there is no "sparse but unmarked" state for a gate to miss.
export const PLAN_SPARSE_MARKER = 'plan-sparse-v2';

// gpt-review keys angle-B/angle-C/claude-data-grounding (plan 4110): the marker is written
// under the worktree's admin dir BY NAME, and `planWorktreeIsSparse` used to test for exactly
// PLAN_SPARSE_MARKER -- so the moment this constant is bumped, every worktree ALREADY CUT under
// the previous name reads dense, `widenPlanWorktree` silently no-ops on it, and the gates that
// widen before they run (the pytest gate, the price trust gate) execute against a tree whose
// heavy stores are still missing. That breaks OTHER live sessions' worktrees, not just the one
// landing the bump, and it does it silently -- the failure surfaces later as a store-shaped test
// error with no connection to the bump. The header above calls the marker "the positive identity
// of a sparse plan worktree", and that identity is "this tooling cut it sparse", which no version
// bump changes. So recognition matches ANY generation; only the WRITE uses the current name, and
// a stale generation is re-stamped on the next widen/narrow as ordinary housekeeping.
const PLAN_SPARSE_MARKER_RE = /^plan-sparse-v\d+$/;
export function planSparseMarkerIn(adminDir, { _readdirSync = readdirSync } = {}) {
  try {
    return _readdirSync(adminDir).find((n) => PLAN_SPARSE_MARKER_RE.test(n)) || null;
  } catch {
    return null;
  }
}

// Repo-root-relative path -> its first segment, POSIX- and Windows-separator tolerant.
// Deliberately NOT main-checkout-allowlist.mjs's `normalizeRel` (/gpt-review key 407a39 proposed
// reusing it): that helper strips a SINGLE leading `./` and no leading `/`, which is exactly the
// bypass /gpt-review key 60f0c7 found -- `././backend/x` or `/backend/x` would not resolve to
// `backend` and would slip past the guard. A guard must not inherit a normalizer weaker than the
// property it enforces, so the leading-prefix strip loops here until it reaches a fixed point.
export function topLevelSegment(relPath) {
  let out = String(relPath).replace(/[\\/]+/g, '/');
  let prev;
  do {
    prev = out;
    out = out.replace(/^[.][/]/, '').replace(/^[/]+/, '');
  } while (out !== prev);
  return out.split('/')[0];
}

// Throw when a coord write targets a path under an excluded top-level directory (the coord write
// cone above). Cheap (pure string work) and checked before anything is built.
//
// plan 4071 T2: `excludes` is a REQUIRED caller-injected parameter (coord.config.json's
// `coordCheckoutExcludedTopLevel`, resolved by `coordWrite` — the one caller — via
// coordConeExcludes). An empty list means "nothing excluded" -- this never throws.
export function assertCoordPathInCone(relPath, { tool = 'coordWrite', excludes } = {}) {
  const top = topLevelSegment(relPath);
  if (!excludes.includes(top)) return;
  throw new Error(
    `coordWrite(${tool}): "${relPath}" lives under "${top}/", which coord.config.json's ` +
      `coordCheckoutExcludedTopLevel keeps out of coord writes (the plan 3802 sparse cone). ` +
      `Coordination writes are for coordination documents; an app-tree file belongs in a ` +
      `normal worktree commit. If this path genuinely must be coord-written, remove "${top}" from that list ` +
      `-- do not widen it silently.`,
  );
}

// The default ref a cone is computed against when the caller names none: origin/master, the tip a
// freshly cut tree is about to sit on, rather than a possibly older HEAD (coning against a stale
// HEAD would miss a top-level directory a sibling just landed). Plan worktrees pass 'HEAD'.
const COORD_CONE_REF = 'origin/master';

// plan 3956: the ONE cone computation, shared by plan worktrees and the land's finish tree. Cone mode
// takes a list of INCLUDED directories, so an EXCLUDE list is turned into its complement: every
// directory that is neither an excluded path nor an ancestor of one is included whole; an ancestor
// of an excluded path is descended into (`git ls-tree -d <ref> -- <ancestor>/`, one level) and its
// siblings included instead. For a top-level exclude like `backend` that walk never descends, so
// the cone is every top-level directory minus the excluded ones, in ls-tree order. For a configured `backend/data/<job-output-dir>` exclude it yields every
// top-level directory except `backend`, plus `backend/{scripts,src,tests}`, plus every
// `backend/data/*` except that job-output dir. Cone mode materialises the FILES of every ancestor
// of an included directory on its own, so `backend/package.json` and `backend/data/<files>` still
// land on disk.
//
// Excludes must be DIRECTORIES: a file cannot be excluded in cone mode (its parent's files come
// along with any included sibling), and `ls-tree -d` never lists it, so a file exclude is silently
// a no-op. Root-level FILES are omitted from the list deliberately -- cone mode always materialises
// those, so naming them would be noise. `ref` is tried first, then HEAD (a fresh test origin or an
// offline clone may have no `origin/master` yet). Returns null both when an empty exclude list
// means dense is genuinely wanted, and when the list cannot be read (a degenerate tip must never
// empty the checkout, plan 3808) -- ensureSparseCheckout (the one caller) tells the two apart by
// re-checking the input list itself: an empty list actively widens an already-sparse checkout back
// to dense, any other null reason leaves the checkout in whatever state it is already in (plan
// 4071 review round 2).
export function sparseConeDirs(dir, { excludes, env, _git = git, ref = COORD_CONE_REF } = {}) {
  const ex = [...excludes].map((p) =>
    String(p)
      .replace(/[\\/]+/g, '/')
      .replace(/\/+$/, ''),
  );
  // plan 4071 review round 1 (finding 31e460): an EMPTY exclude list means DENSE (no cone),
  // not "a cone listing every current top-level directory". Without this early return, the
  // walk below finds nothing to exclude and pushes every top-level dir into `include`, which
  // is non-empty and so was returned as a real cone -- one pinned to TODAY's top-level
  // directories. A later rebase/merge that adds a new top-level source directory would then
  // never be admitted into an already-cut worktree: `sparse-checkout set --cone` only ever
  // widens on a subsequent CALL with a wider list, and a config-less repo's plan worktrees
  // are documented (coord.config.json's core default `planWorktreeExcludedPaths: []`) to be
  // cut fully dense.
  if (ex.length === 0) return null;
  const lsDirs = (useRef, prefix) => {
    const args = ['ls-tree', '--name-only', '-d', useRef];
    if (prefix) args.push('--', `${prefix}/`);
    return _git(dir, args, { env })
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
  };
  let useRef = ref;
  let top;
  try {
    top = lsDirs(useRef, '');
  } catch {
    try {
      useRef = 'HEAD';
      top = lsDirs(useRef, '');
    } catch {
      return null;
    }
  }
  const include = [];
  const walk = (kids) => {
    for (const k of kids) {
      if (ex.includes(k)) continue;
      if (ex.some((e) => e.startsWith(`${k}/`))) walk(lsDirs(useRef, k));
      else include.push(k);
    }
  };
  try {
    walk(top);
  } catch {
    // A cone is all-or-nothing. An ancestor whose subtree could not be listed would leave every
    // sibling under it out of the include list, and a worktree cut on that list would silently
    // lack files the tip carries -- the failure mode is missing-file errors in tests and gates
    // that look like real breaks. null means "no cone" (the caller leaves the checkout dense);
    // a partial cone is never returned (/gpt-review keys f66338, c3c8f7, 0cf542 -- three
    // finders, one root cause).
    return null;
  }
  return include.length ? include : null;
}

// What git itself says about `dir`'s sparse state: whether sparse checkout is enabled in this
// worktree's config, and the cone directories it currently holds (`sparse-checkout list`; empty
// when disabled or unreadable). This is the ground truth the marker files below are only a cache
// of -- see ensureSparseCheckout for why both are consulted.
export function readSparseState(dir, { env, _git = git } = {}) {
  let enabled = false;
  try {
    // `--worktree`: the scope `sparse-checkout set`/`disable` write to (config.worktree when
    // extensions.worktreeConfig is on, else the repo-local config) -- never the global/system
    // layers, so an inherited host-level `core.sparseCheckout` cannot make a dense tree read
    // sparse. `--type=bool`: git normalises 1/yes/on/true to `true`, so no spelling is missed
    // (/gpt-review keys c4339f, 7b167b).
    enabled =
      _git(dir, ['config', '--worktree', '--type=bool', '--get', 'core.sparseCheckout'], {
        env,
      }).trim() === 'true';
  } catch {
    /* unset reads as exit 1: not sparse */
  }
  if (!enabled) return { enabled: false, dirs: [] };
  let dirs = [];
  try {
    dirs = _git(dir, ['sparse-checkout', 'list'], { env })
      .split('\n')
      .map((l) => l.trim().replace(/\/+$/, ''))
      .filter(Boolean);
  } catch {
    /* enabled but no readable pattern list: treat as "no cone", which forces a re-apply */
  }
  return { enabled, dirs };
}

const sameDirSet = (a, b) =>
  a.length === b.length && [...a].sort().join('\n') === [...b].sort().join('\n');

// Force `dir` back to a DENSE checkout. Called whenever the cone could not be applied cleanly:
// `sparse-checkout set --cone` can fail partway through, leaving a checkout narrowed to some
// subset of dirs but NOT the full want-list -- which would break the very coordination writes
// this speedup exists to serve (/gpt-review keys 98cdbd, 3192cf, 1b9a05, 775e24, be892b, all one
// root cause). Dense is the only safe fallback state.
// The disable goes through gitWithLockRetry, not a bare `_git` (/gpt-review key 606a54): this
// runs right after two `set` attempts already failed, and index-lock
// contention is by far the likeliest reason all three would fail together. A bare call swallowed
// that transient error and left the checkout narrowed -- the one state this function exists to
// prevent. The retry only covers lock / transient-index-write / ref-race errors and rethrows
// everything else immediately, so a git that genuinely cannot do sparse-checkout still falls
// straight through to the catch below at no added cost, and the best-effort contract is unchanged.
// Returns true when the disable went through, false when git refused it -- the caller decides
// what that means (a plan-worktree cut re-runs the disable itself and fails
// the cut loudly if git still refuses, so a partially narrowed tree is never handed to a session
// as "dense" -- /gpt-review key 2657c5).
function forceCoordDense(dir, { env, _git = git } = {}) {
  try {
    gitWithLockRetry(dir, ['sparse-checkout', 'disable'], { env, _git });
    return true;
  } catch {
    return false;
  }
}

// Apply a cone to `dir` when it is not already applied for the CURRENT tip. Returns true when the
// cone was (re)applied. plan 3956 generalised this from the coord-only helper: `excludes` and
// `markerName` are what differ between callers; everything below -- the marker recompute, the
// --sparse-index fallback, the dense fallback -- is shared. ensurePlanSparseCheckout and the
// land's finish tree (done-worktree) are the call sites.
//
// The marker records the exact directory list it was written for, and that list is recomputed and
// compared on every call rather than trusted. An early draft treated the marker's mere EXISTENCE as
// "already correct", which froze the cone at first-apply time: a NEW top-level coordination
// directory added later would never be materialised, and a coord write targeting it would fail on a
// tree that silently lacked it (/gpt-review keys 1ff2b5, 65ccc5, 841f15, 061186, f8b732, 4e2f4c,
// 44b4b2, ecd81c, f9bd14 -- nine finders, one root cause). That defeated the whole point of keying
// the cone off an EXCLUDE list. The recompute is one `ls-tree -d` on the root tree, measured at
// ~70ms on this host against the ~4.7s the cone saves, so correctness here is close to free.
//
// Best-effort by contract: a git too old for `--sparse-index`, or any other sparse-checkout
// failure, must never break a coordination write -- we fall back to `set --cone` without
// `--sparse-index`, and on any failure past that we force the checkout DENSE and leave the marker
// unwritten so a later healthy call retries. A dense checkout is slow, not wrong.
//
// Retrying forever on a PERSISTENT failure is deliberate (/gpt-review key fd76f4). The cost is one
// `ls-tree` plus a couple of failing git calls per write (~a few hundred ms); the alternative — a
// "gave up" marker — would freeze a TRANSIENT failure into permanent dense operation, which is the
// far worse outcome given a transient index-lock collision is the likeliest failure here and the
// steady-state win is ~4.7s per write. Cheap-and-self-healing beats sticky-and-fast.
export function ensureSparseCheckout(
  dir,
  {
    excludes,
    markerName,
    ref = COORD_CONE_REF,
    strictRefresh = false,
    attempts,
    delayMs,
    env,
    _git = git,
    _existsSync = existsSync,
    _writeFileSync = writeFileSync,
  } = {},
) {
  // plan 4071 review round 3 (finding 5dbf97): materialise `excludes` into an array ONCE, here at
  // the top, and thread THAT array to every downstream use (sparseConeDirs below, the empty-list
  // check). `excludes` may be a one-shot iterable (a generator) -- consuming it twice, once inside
  // sparseConeDirs's own `[...excludes]` and again for the empty-list check that used to read
  // `excludes` directly, made the SECOND read see an already-exhausted iterable as empty regardless
  // of what the caller actually passed, which could force an already-sparse checkout dense even
  // when the real exclude list was non-empty.
  const excludesArr = [...excludes];
  let adminDir;
  try {
    adminDir = _git(dir, ['rev-parse', '--absolute-git-dir'], { env }).trim();
  } catch (e) {
    if (strictRefresh) throw e;
    return false; // not a usable worktree yet -- the caller's own error path owns this
  }
  const dirs = sparseConeDirs(dir, { excludes: excludesArr, env, _git, ref });
  if (!dirs) {
    // plan 4071 review round 2 (keys 26b7de, 504c8b, 51f33d): sparseConeDirs returns null for
    // two different reasons, and they need different responses here. When the CALLER handed an
    // empty exclude list, dense is what was actually asked for -- so an already-sparse checkout
    // (a config that used to carry excludes, since emptied) must be actively widened back to
    // dense, the same operation `cut-worktree.mjs --widen` performs, not merely left alone.
    // Every OTHER null reason (an unreadable/degenerate tip, a partial-walk failure) still means
    // "leave the checkout in whatever state it is already in" -- the pre-existing contract this
    // function must not disturb.
    if (excludesArr.length === 0) {
      const live = readSparseState(dir, { env, _git });
      if (!live.enabled) return false; // already dense: nothing to do, no git call
      const disabled = forceCoordDense(dir, { env, _git });
      if (strictRefresh && (!disabled || readSparseState(dir, { env, _git }).enabled)) {
        throw new Error(
          'could not switch to dense for empty planWorktreeExcludedPaths (check git sparse-checkout disable)',
        );
      }
      if (disabled) {
        const marker = join(adminDir, markerName);
        try {
          if (_existsSync(marker)) unlinkSync(marker);
        } catch {
          /* a stale marker over a dense tree only costs one wasted re-apply attempt */
        }
      }
      return disabled;
    }
    if (strictRefresh) throw new Error('could not calculate a sparse cone from HEAD');
    return false;
  }
  const want = `${dirs.join('\n')}\n`;
  const marker = join(adminDir, markerName);
  if (_existsSync(marker)) {
    try {
      // A matching marker says the cone was applied for this list ONCE; it does not say the
      // checkout still carries it. An interrupted apply, or a hand `sparse-checkout add` since
      // (the 2026-09-08 coord-checkout incident), leaves a matching marker over a different
      // cone, and trusting the marker alone would skip the repair forever (/gpt-review keys
      // f63998, 941d78). So the steady-state check is marker AND git's own pattern list --
      // two file reads, ~80 ms on this host -- and any mismatch re-applies.
      if (readFileSync(marker, 'utf8') === want) {
        const live = readSparseState(dir, { env, _git });
        if (live.enabled && sameDirSet(live.dirs, dirs)) return false; // correct for this tip
      }
    } catch {
      /* unreadable marker -- fall through and re-apply */
    }
  }
  try {
    try {
      gitWithLockRetry(dir, ['sparse-checkout', 'set', '--cone', '--sparse-index', ...dirs], {
        env,
        _git,
        attempts,
        delayMs,
      });
    } catch (e) {
      // plan 5898 S2: a lock-class error means gitWithLockRetry already exhausted its window; it
      // is NOT "git too old for --sparse-index", so never try the plain cone (or go dense) on it.
      const detail = errText(e);
      if (LOCK_RX.test(detail)) throw e;
      if (strictRefresh && !/unknown option.*sparse-index/i.test(detail)) throw e;
      // a git too old for --sparse-index: retry the plain cone
      gitWithLockRetry(dir, ['sparse-checkout', 'set', '--cone', ...dirs], {
        env,
        _git,
        attempts,
        delayMs,
      });
    }
  } catch (e) {
    // plan 5898 S2: lock exhaustion propagates loudly and leaves the checkout as it is (sparse);
    // only a non-lock refusal falls back to dense, and says so with git's own error.
    if (strictRefresh || LOCK_RX.test(errText(e))) throw e;
    console.error(
      `coord-git: sparse-checkout set --cone refused in ${dir}; falling back to a DENSE checkout: ${errText(e).trim().split('\n')[0]}`,
    );
    forceCoordDense(dir, { env, _git });
    try {
      if (_existsSync(marker)) unlinkSync(marker);
    } catch {
      /* a stale marker over a dense tree only costs one wasted re-apply attempt */
    }
    return false;
  }
  if (strictRefresh) {
    const live = readSparseState(dir, { env, _git });
    if (!live.enabled || !sameDirSet(live.dirs, dirs)) {
      throw new Error('live sparse cone does not match the cone calculated from HEAD');
    }
  }
  try {
    _writeFileSync(marker, want, 'utf8');
  } catch (e) {
    if (strictRefresh) throw e;
    // No marker, no cone. The marker is what makes a sparse tree RECOGNISABLE as one this
    // tooling cut (planWorktreeIsSparse below keys on it), so a cone left standing with the
    // marker unwritten would be a sparse worktree the widening gates cannot see. Dense is slow,
    // not wrong; the next healthy call re-applies (/gpt-review keys 28ea89, a9653c, 5d6a7d).
    forceCoordDense(dir, { env, _git });
    return false;
  }
  return true;
}

// A plan worktree's call site (plan 3956): the nested exclude list, coned against the worktree's
// OWN HEAD -- at cut time that is the tip just cut (origin/master, or the adopted branch for a
// `--adopt` cut), which is exactly the tree about to be checked out. Applied ONCE, between `worktree add
// --no-checkout` and the populating `checkout` (the plan-3802 sequence, so the dense tree is never
// written and then deleted again). A later merge/rebase that brings NEW directories under an
// excluded path's ancestors leaves them skip-worktree (git's normal sparse behaviour, no error);
// `widenPlanWorktree` materialises the excluded folder on demand.
//
// plan 4071 T2: `excludes` is caller-injected (coord.config.json's `planWorktreeExcludedPaths`) --
// every caller (cut-worktree.mjs's cutWorktree, and narrowPlanWorktree below) resolves it once and
// passes it down.
export function ensurePlanSparseCheckout(
  dir,
  { excludes, env, _git = git, _existsSync = existsSync, _writeFileSync = writeFileSync } = {},
) {
  return ensureSparseCheckout(dir, {
    excludes,
    markerName: PLAN_SPARSE_MARKER,
    ref: 'HEAD',
    env,
    _git,
    _existsSync,
    _writeFileSync,
  });
}

// True when `dir` is a plan worktree that is SPARSE right now: git's own worktree config says
// sparse AND the plan marker is present. Both halves carry meaning. The config is the live
// state -- a widened worktree (`sparse-checkout disable` flips it to false) reads dense even if
// a marker lingers. The marker is the POSITIVE identity -- it is written only by
// ensurePlanSparseCheckout, and only when the cone applied (a marker that could not be written
// forces the cut dense, see ensureSparseCheckout), so a hand-narrowed checkout, the coord
// checkout, or any sparse tree this tooling did not cut reads false and is never widened by a
// gate (/gpt-review keys a9653c, 9e0599, 5d6a7d: an earlier round keyed on "sparse and not the
// coord checkout", which would have disabled ANY sparse checkout a pytest-scoped push ran
// from). Best-effort: an unreadable worktree reads false (dense is the safe answer for every
// caller).
export function planWorktreeIsSparse(
  dir,
  { env, _git = git, _existsSync = existsSync, _readdirSync = readdirSync } = {},
) {
  try {
    const adminDir = _git(dir, ['rev-parse', '--absolute-git-dir'], { env }).trim();
    // Any marker GENERATION counts -- see PLAN_SPARSE_MARKER_RE's own comment for why testing
    // the current name alone orphaned every in-flight worktree on each bump. The fast path is
    // still a single existsSync for the overwhelmingly common current-generation case.
    if (
      !_existsSync(join(adminDir, PLAN_SPARSE_MARKER)) &&
      !planSparseMarkerIn(adminDir, { _readdirSync })
    )
      return false;
    return readSparseState(dir, { env, _git }).enabled;
  } catch {
    return false;
  }
}

// Make a sparse plan worktree DENSE ("widen"): one `sparse-checkout disable`, which materialises
// everything the tip carries -- the six excluded stores AND any directory a later merge/rebase
// brought in under their ancestors (a fixed `sparse-checkout add` of the six paths would leave
// such a newcomer skip-worktree while the worktree already read as dense: /gpt-review key
// 941d78). Idempotent; a no-op (returns false) on a dense worktree. The marker is removed
// afterwards as housekeeping only -- git's config, not the marker, is what planWorktreeIsSparse
// reads. Never re-cut a worktree to get the folder back; this is the sanctioned door.
export function widenPlanWorktree(dir, { env, _git = git, _existsSync = existsSync } = {}) {
  if (!planWorktreeIsSparse(dir, { env, _git, _existsSync })) return false;
  // `advice.sparseIndexExpanded=false`: the disable legitimately expands the sparse index once,
  // and git's eight-line hint about it is noise on a deliberate widen.
  gitWithLockRetry(dir, ['-c', 'advice.sparseIndexExpanded=false', 'sparse-checkout', 'disable'], {
    env,
    _git,
  });
  try {
    const adminDir = _git(dir, ['rev-parse', '--absolute-git-dir'], { env }).trim();
    // Whichever GENERATION this worktree was cut under (plan 4110) — unlinking only the current
    // name would leave a bumped-past marker behind on an older tree, which now still reads as
    // the sparse identity, so the widen would not fully clear it.
    const marker = planSparseMarkerIn(adminDir) || PLAN_SPARSE_MARKER;
    unlinkSync(join(adminDir, marker));
  } catch {
    /* the worktree reads dense by git's own config either way; the marker is only the identity half */
  }
  return true;
}

// True iff `dir` is the repository's MAIN checkout rather than a linked worktree: a linked
// worktree's admin dir is `.git/worktrees/<name>` while the common dir is `.git`; in the main
// checkout the two are the same directory.
//
// Both sides are canonicalised with realpathSync before comparison (/gpt-review round-2 keys
// 2197b9, f50ea4, 10a5ed, 3b1e2d, d4dcb1): a bare resolve() is lexical, so any alias for the same
// directory -- a symlinked path, a Windows 8.3 name, a case difference on a case-insensitive
// volume -- compared unequal and walked straight past a guard whose entire job is to keep a
// destructive operation off a checkout every session shares. `--git-common-dir` may come back
// relative, and it is relative to the command's cwd, which is `dir`.
//
// Canonicalisation that CANNOT silently degrade (/gpt-review round-3 keys 6092f3, 349c7f, 2d66ce,
// a3a7a2): an earlier draft fell back to a lexical resolve() when realpathSync threw, which put
// straight back the alias bypass the canonicalisation exists to close. Nothing is swallowed now —
// a realpath or git failure propagates, and narrowPlanWorktree turns it into a REFUSAL. The two
// error directions are not symmetric: a wrong refuse costs one loud, recoverable failed narrow,
// while a wrong allow runs a destructive sparse-checkout over a checkout every session in the
// sandbox shares. Both paths come from git and therefore exist, so a throw here is exceptional.
//
// Deliberately NOT check-coordination-branch.mjs's `isMainCheckout`: that module imports THIS one
// (GIT_MAXBUFFER), so reusing it here would be a circular import — and it takes a cwd with no
// `_git` seam and fails OPEN to "main", the opposite of what this caller needs.
function isMainCheckoutDir(dir, { env, _git = git, _realpathSync = realpathSync } = {}) {
  const adminDir = _realpathSync(_git(dir, ['rev-parse', '--absolute-git-dir'], { env }).trim());
  const commonDir = _realpathSync(
    resolve(dir, _git(dir, ['rev-parse', '--git-common-dir'], { env }).trim()),
  );
  return adminDir === commonDir;
}

// The whole-repo operations that make a narrow unsafe at ANY path. Each is a state whose working
// tree is mid-edit and whose resolution may not be committed yet, so `sparse-checkout set` dropping
// a file outside the new cone could destroy a conflict resolution that exists nowhere else. These
// live in the WORKTREE's own admin dir (`rev-parse --absolute-git-dir`), not the common dir, so a
// sibling worktree's rebase never blocks this one.
const NARROW_BLOCKING_GIT_STATES = Object.freeze([
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'rebase-merge',
  'rebase-apply',
]);

function blockingWorktreeStates(adminDir, exists = existsSync) {
  return NARROW_BLOCKING_GIT_STATES.filter((state) => exists(join(adminDir, state))).map(
    (state) => `(${state} present: an operation is in progress)`,
  );
}

export function validatePlanWorktreeUpdate(dir, { _git = git } = {}) {
  const top = _git(dir, ['rev-parse', '--show-toplevel']).trim();
  if (realpathSync(dir) !== realpathSync(top)) {
    throw new Error(`--update requires the exact worktree root: "${top}"`);
  }
  if (isMainCheckoutDir(dir, { _git })) {
    throw new Error('--update requires a linked worktree');
  }
  const adminDir = _git(dir, ['rev-parse', '--absolute-git-dir']).trim();
  const states = blockingWorktreeStates(adminDir);
  if (states.length) throw new Error(`--update refused: ${states.join(', ')}`);
  const branch = _git(dir, ['branch', '--show-current']).trim();
  if (!branch) throw new Error('--update refuses a detached HEAD');
  if (!branch.startsWith('worktree-')) throw new Error('--update requires a worktree-* branch');
  return adminDir;
}

export function refreshPlanSparseCone(dir, { excludes, _git = git, attempts, delayMs }) {
  const { blockers } = planNarrowBlockers(dir, { excludes, _git });
  if (blockers.length) {
    throw new Error(`cannot safely narrow the worktree:\n  ${blockers.join('\n  ')}`);
  }
  return ensureSparseCheckout(dir, {
    excludes,
    markerName: PLAN_SPARSE_MARKER,
    ref: 'HEAD',
    strictRefresh: true,
    _git,
    attempts,
    delayMs,
  });
}

// What stands between `dir` and a safe narrow, split into the two classes that differ in kind:
//   blockers  — tracked content that `sparse-checkout set` WOULD DESTROY: an uncommitted change or
//               staged content under an excluded path, or an in-progress merge/rebase/cherry-pick/
//               revert. Unrecoverable if we get it wrong, so the caller refuses on any hit.
//   untracked — content sparse-checkout does NOT manage and therefore does NOT free. It never
//               blocks (nothing is at risk) but it is REPORTED, because it is the difference
//               between "the stores are off disk" and "the allowance is back": render output and
//               scratch written into a store during the run survive the narrow untouched.
// Ignored files are untracked too and are deliberately NOT enumerated here — `status` would need
// `--ignored` and the honest residual measurement is a size walk of what is left on disk after the
// narrow (cut-worktree's `narrowWorktree` does that), not a file list. What this reports is the
// cheap, precise half: files git can name.
//
// plan 4071 T2: `excludes` is caller-injected (coord.config.json's `planWorktreeExcludedPaths`)
// rather than the former module constant.
export function planNarrowBlockers(
  dir,
  { excludes, env, _git = git, _existsSync = existsSync } = {},
) {
  const blockers = [];
  const untracked = [];
  let adminDir = null;
  try {
    adminDir = _git(dir, ['rev-parse', '--absolute-git-dir'], { env }).trim();
  } catch {
    // Not a usable worktree. Report it as a blocker rather than narrowing something we cannot
    // even interrogate — the whole point of this gate is that being wrong is unrecoverable.
    return { blockers: ['(not a readable git worktree)'], untracked, adminDir: null };
  }
  blockers.push(...blockingWorktreeStates(adminDir, _existsSync));
  let out = '';
  try {
    // `--untracked-files=all` so an untracked file deep inside a store is named individually
    // rather than collapsed to its directory — the residual report is only useful if it points
    // at something. Pathspec-scoped to the six stores: a dirty file ELSEWHERE in the worktree is
    // none of this gate's business (the narrow does not touch it), and blocking on it would make
    // the door unusable from exactly the mid-land moment it exists for.
    out = _git(dir, ['status', '--porcelain', '--untracked-files=all', '--', ...excludes], { env });
  } catch {
    // A status we cannot read is not evidence of a clean tree. Same reasoning as above: refuse.
    return {
      blockers: [...blockers, '(git status over the excluded paths failed)'],
      untracked,
      adminDir,
    };
  }
  for (const line of out.split('\n')) {
    if (!line.trim()) continue;
    // Porcelain v1: two status chars then a space then the path ("?? path" for untracked).
    // Anything that is not `??` is tracked content git would drop with the cone — including
    // `R  a -> b` renames and `D ` deletions, which are edits we must not silently discard.
    if (line.startsWith('??')) untracked.push(line.slice(3).trim());
    else blockers.push(line.trim());
  }
  return { blockers, untracked, adminDir };
}

// Make a DENSE plan worktree sparse again ("narrow") -- the missing half of widenPlanWorktree
// (plan 4020). Applies the plan cone via ensurePlanSparseCheckout, so it works on a worktree that
// was cut dense BY CLASS (every 🟥 SEED-WRITE and every Pipe/DQ plan, per planWorktreeMode) and
// never carried a cone at all, not only on one that was widened. That is the whole point: plan
// 3982 built and pushed clean and then could not land, because `next build` ENOSPC'd in a sandbox
// whose dense worktree was holding 3.7 GB of stores it never needed, and there was no door back.
//
// REFUSES rather than destroys. `sparse-checkout set` removes tracked files outside the new cone,
// so a narrow over an uncommitted change under a store deletes work that exists nowhere else --
// the one failure here that cannot be undone. planNarrowBlockers is therefore a GATE, not a
// warning: on any hit this throws and changes nothing.
//
// Returns `false` (no-op) when the worktree is already narrowed TO THIS CONE, mirroring
// widenPlanWorktree's idempotent contract -- so a retry loop cannot report a second phantom
// saving. Otherwise returns what it excluded plus the untracked residual sparse-checkout did NOT
// free. "Already narrowed" is decided by ensurePlanSparseCheckout, which compares git's live
// pattern list against the wanted one, NOT by the marker alone: the marker only records that a
// cone was applied once, so a hand `sparse-checkout add` would otherwise leave a marked, sparse
// worktree with a store back on disk being waved through as "nothing to do" -- the silent miss
// this whole function exists to prevent (see the `!applied` branch below).
//
// plan 4071 T2: `excludes` is caller-injected (coord.config.json's `planWorktreeExcludedPaths`) --
// threaded through to planNarrowBlockers, ensurePlanSparseCheckout and sparseConeDirs below, and
// into every message/return value that used to read the module constant.
export function narrowPlanWorktree(
  dir,
  { excludes, env, _git = git, _existsSync = existsSync, _writeFileSync = writeFileSync } = {},
) {
  // plan 4071 review round 3 (finding 5dbf97): materialise `excludes` into an array ONCE, before
  // its very first use below -- `excludes` may be a one-shot iterable (a generator), and this
  // function reads it repeatedly (planNarrowBlockers's status pathspec, ensurePlanSparseCheckout,
  // the direct sparseConeDirs call for the postcondition, the length/spread in the throw and
  // return below). A generator consumed by the first of those would read as empty to every later
  // one, silently mis-narrowing or mis-reporting. Every reference below reads THIS array.
  const excludesArr = [...excludes];
  // The MAIN checkout is never a narrow target (/gpt-review keys 3239fa, e489c2). Unlike
  // widenPlanWorktree, this function deliberately does NOT require the plan marker -- it has to
  // work on a worktree cut dense BY CLASS that never carried a cone -- so the marker cannot be
  // what keeps it off a shared tree, and `--narrow --dir <path>` hands it a directory from a
  // caller with no slug. Narrowing the main checkout's `backend/data` is named OUT OF SCOPE by
  // plan 4020 for a reason: every session in the sandbox shares it. A linked worktree's admin dir
  // (`.git/worktrees/<name>`) differs from the common dir (`.git`); the main checkout's is the
  // common dir. `--git-common-dir` can come back relative, so it is resolved against `dir` --
  // `_git` runs with cwd=dir, which is what that relative path is relative to.
  let isMain;
  try {
    isMain = isMainCheckoutDir(dir, { env, _git });
  } catch (e) {
    // Cannot PROVE this is a plan worktree ⇒ refuse (see isMainCheckoutDir on the asymmetry).
    throw new Error(
      `narrowPlanWorktree: REFUSED — could not establish whether "${dir}" is the MAIN checkout ` +
        `(${e.message}). Refusing rather than risk narrowing a checkout every session shares.`,
    );
  }
  if (isMain)
    throw new Error(
      `narrowPlanWorktree: REFUSED — "${dir}" is the MAIN checkout, not a plan worktree. ` +
        `Narrowing a checkout every session shares is out of scope (plan 4020); narrow the plan worktree instead.`,
    );
  const { blockers, untracked } = planNarrowBlockers(dir, {
    excludes: excludesArr,
    env,
    _git,
    _existsSync,
  });
  if (blockers.length) {
    throw new Error(
      `narrowPlanWorktree: REFUSED — narrowing would discard uncommitted work under the excluded stores.\n` +
        `${blockers.map((b) => `  ${b}`).join('\n')}\n` +
        `Commit or stash the listed path(s) (or finish the in-progress operation), then narrow again.`,
    );
  }
  const applied = ensurePlanSparseCheckout(dir, {
    excludes: excludesArr,
    env,
    _git,
    _existsSync,
    _writeFileSync,
  });
  // plan 4071 review round 3 (findings f2e5cf/b33832): an EMPTY exclude list means the WANTED end
  // state is DENSE, not a cone -- ensureSparseCheckout above already treats it that way (forcing an
  // already-sparse checkout back to dense, or no-oping on an already-dense one). The postcondition
  // below must ask the matching question for that case: is the checkout dense, not "is a cone in
  // place" -- sparseConeDirs legitimately returns null for an empty list (see its own comment), so
  // asserting `wantDirs` truthy for THIS case would throw on every successful dense outcome,
  // including a no-op on an already-dense worktree. The core default (`planWorktreeExcludedPaths:
  // []`) hits this path on every non-vetapp checkout's `--narrow`.
  if (excludesArr.length === 0) {
    const liveDense = readSparseState(dir, { env, _git });
    if (liveDense.enabled) {
      throw new Error(
        `narrowPlanWorktree: "${dir}" still reads SPARSE after the attempt, but the exclusion list ` +
          `is empty (dense was wanted) — the sparse-checkout config was not disabled.`,
      );
    }
    // Dense achieved (or already was). `applied` says only whether THIS call did the work.
    return applied ? { narrowed: true, excluded: [], untracked } : false;
  }
  // The POST-CONDITION is VERIFIED, never inferred from `applied` alone (/gpt-review round-1 keys
  // cba137/98e984/0ce9f3/a3f9ae/415ad8 and round-2 keys 75fe1f/556aa0/35e7e6/2cfba2/bb379d -- ten
  // finders across two rounds, one root cause that survived the first fix). Both earlier designs
  // asked a WEAKER proxy: "is the marker there", then "is it sparse afterwards". Each has a state
  // that answers yes over a worktree still carrying a store -- a hand `sparse-checkout add` for
  // the first, and for the second an ensureSparseCheckout failure path that returns false having
  // touched neither config nor marker (a cone it could not compute).
  //
  // What is checked is the cone ITSELF -- git's live pattern list against a freshly recomputed
  // want-list -- which is the same comparison ensureSparseCheckout uses to decide its own
  // short-circuit, and is authoritative in a way neither proxy was. An uncomputable want-list is
  // itself a failure: if we cannot say what the cone should be, we cannot claim it is applied.
  //
  // NOT a disk check (`existsSync` on the six paths): that conflates two different things and was
  // wrong. Sparse-checkout removes TRACKED files; a store directory holding untracked or ignored
  // content survives the narrow by design -- which is precisely the residual this function
  // reports rather than pretends away -- so "the directory is still there" is a normal successful
  // narrow, not a failure. The repo's own untracked-residual test caught this.
  const wantDirs = sparseConeDirs(dir, {
    excludes: excludesArr,
    env,
    _git,
    ref: 'HEAD',
  });
  const live = readSparseState(dir, { env, _git });
  // The MARKER is part of the post-condition, not housekeeping (/gpt-review round-3 key cb7f5e):
  // widenPlanWorktree is gated on planWorktreeIsSparse, which needs marker AND config, so a cone
  // applied without the marker would be a worktree this tooling could narrow but never widen
  // again by the sanctioned door. Asserting it here is what makes the narrow REVERSIBLE.
  const marked = planWorktreeIsSparse(dir, { env, _git, _existsSync });
  if (!wantDirs || !live.enabled || !sameDirSet(live.dirs, wantDirs) || !marked) {
    throw new Error(
      `narrowPlanWorktree: the sparse cone is NOT in place on "${dir}" after the attempt — nothing was freed, ` +
        `and the ${excludesArr.length} heavy stores are still checked out. ` +
        `(${
          !wantDirs
            ? 'the cone could not be computed from HEAD'
            : !live.enabled
              ? 'the worktree reads DENSE'
              : !sameDirSet(live.dirs, wantDirs)
                ? "git's cone does not match the wanted one"
                : 'the plan-sparse marker is missing, so --widen could never reverse this'
        })`,
    );
  }
  // Cone verified. `applied` now says only WHICH of the two good outcomes this was: the cone was
  // (re)applied by this call, or it was already correct and nothing needed doing.
  return applied ? { narrowed: true, excluded: excludesArr, untracked } : false;
}

// Shared clock-skew clamp used by stale-file readers.
export function clampedAgeMs(nowMs, refMs) {
  if (!Number.isFinite(refMs)) return NaN;
  return Math.max(0, nowMs - refMs);
}

// plan 1621: a single rmSync attempt against a Windows file-lock class error (EBUSY|EPERM|ENOTEMPTY
// — a killed process left an open handle under `.git/worktrees/<name>/`, the incident class
// docs/coord/worktrees.md documents). On that class, sleeps for `backoff(attempt)` and
// returns the caught error so the CALLER's own retry loop can decide to try again; any other error
// is not transient and rethrows immediately. Returns `null` on success. Generalized by plan 1640 out
// of the retired coord checkout's recreate loop; land-lib.mjs's reclaimLandDirIfSafe wraps it in
// its own small bounded loop. Seams `_rmSync`/`_sleep`/`backoff` for tests.
export function attemptRmSyncWithBackoff(
  path,
  rmOpts,
  attempt,
  {
    _rmSync = rmSync,
    _sleep = sleepSync,
    backoff = (a) => backoffMs(a, { base: 100, cap: 1000 }),
  } = {},
) {
  try {
    _rmSync(path, rmOpts);
    return null;
  } catch (e) {
    if (!/EBUSY|EPERM|ENOTEMPTY/i.test(`${e?.code || ''}${e?.message || ''}`)) throw e;
    _sleep(backoff(attempt));
    return e;
  }
}

// Coordination operation journal: publishToRef journals every coord write (plan 5540).
// Writes are best-effort evidence for the derived read timeout and coord-op-stats.
// The shared Git common directory owns the size-rotated journal and its archives.
const COORD_OP_JOURNAL_BASENAME = 'coord-op-journal.jsonl';
export function coordOpJournalPath(mainDir) {
  return join(resolveCommonDirPath({ anchor: mainDir }), COORD_OP_JOURNAL_BASENAME);
}

const JOURNAL_ROTATE_BYTES = 256 * 1024;
// Exported (plan 4087 round-3 review, finding 1) so coord-op-stats.mjs's overlap-only journal
// trim can bound its match window to the SAME 200 lines rotation actually copies, instead of a
// second hardcoded copy of this number drifting from it.
export const JOURNAL_KEEP_LINES = 200;

// ── plan 2948: clock-free process identity for the journal's liveness signal ─────────────
// A journal entry's `pid` alone cannot answer "is the owner still alive": the OS recycles
// pids, so a long-dead window whose number was reissued reads as live forever. The wall
// clock was the only thing bounding that hazard (REBASE_WINDOW_RECENT_MS), which put the
// whole signal at the mercy of a wrong clock — the oscillation plan 2939 measured across
// three review rounds and refused to patch a fourth time.
//
// The fix is to stop asking TIME and ask IDENTITY, which is the SAME question plan 2738
// already answered for the worktree lock and for the same reason ("existence is not
// identity" — its own header). The OS probe is therefore `processStartToken`, reused
// verbatim, never a second copy: it already reads `/proc/<pid>/stat` field 22 through
// kill-tree's one `procStatFields` parsing convention, already prefers PowerShell's
// FILETIME over `tasklist` on win32, and already memoises this process's own token so a
// hot path pays for it once.
//
// What this layer ADDS is the one property the lock does not need and the journal does: a
// coord-op journal entry OUTLIVES A REBOOT (the residue it describes is still on disk after
// one), while a worktree lock does not. Linux's field 22 is ticks-SINCE-BOOT, so across a
// reboot a recycled pid can land on the same tick count and read as live. So the token is
// qualified before it is stored:
//
//   linux  →  `linux:<boot_id>:<starttime-ticks>`   boot_id from /proc/sys/kernel/random/boot_id
//   win32  →  `win32:<FILETIME int64>`              absolute already; a reboot cannot repeat it
//   else   →  null
//
// If the boot id cannot be read, this returns NULL rather than an unqualified token. That is
// the safe direction and the whole reason the qualifier exists: an unqualified Linux token is
// exactly the across-reboot collision above, and a collision here SPARES dead residue, which
// is the MAIN-wedging failure this plan was written to remove. `null` means "no identity
// evidence", which the caller degrades to the wall-clock path (grill ruling 6) — a bounded
// answer, never a wrong one.
//
// `darwin` and other BSDs return null deliberately. `processStartToken` does answer there, via
// `ps -o lstart=`, but only to one-SECOND resolution — a pid recycled inside the same second
// yields an identical token. The worktree lock accepts that because its fallback is an age
// CEILING that still reaps; ours would be a false spare. The repo's two real hosts are Windows
// and Linux, so this costs nothing real and keeps the fail direction honest.
export function rebaseOwnerToken(
  pid,
  {
    platform = process.platform,
    _startToken = processStartToken,
    _procStatFields = procStatFields,
    _readFile = readFileSync,
  } = {},
) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (platform === 'win32') {
    const start = _startToken(pid);
    return start ? `win32:${start}` : null;
  }
  if (platform !== 'linux') return null;
  // ONE `/proc` snapshot answers both questions, deliberately — `processStartToken` is NOT used
  // on this path, for two reasons its own callers do not have:
  //   • Its POSIX branch falls back to `ps -o lstart=` when /proc is unreadable, which resolves
  //     only to the SECOND. Labelling that as a `linux:<boot>:<ticks>` token would quietly
  //     promote a one-second-resolution value into a reboot-qualified identity, and a pid
  //     recycled inside that second would read as the SAME process — a false spare, which is the
  //     MAIN-wedging direction. The worktree lock can accept it (its fallback is an age ceiling
  //     that still reaps); we cannot.
  //   • A separate state probe and start probe are two reads of a moving target: a process can
  //     exit and be reaped between them, so the pair could describe two different moments.
  // `procStatFields` — the shared parsing convention, still reused — gives state and starttime
  // from the same read: [0] = state, and /proc field N is index N-3, so field 22 → index 19.
  const fields = _procStatFields(pid);
  if (!fields) return null; // no /proc, or the pid is gone — no identity evidence
  // A ZOMBIE is dead but not yet reaped, so it keeps its pid AND its start time; identity alone
  // would read it as live forever. Its liveness is settled by `pidAlive` (which reads the same
  // state field), not here — this only refuses to MINT an identity for a corpse.
  if (fields[0] === 'Z') return null;
  const ticks = String(fields[19] ?? '').trim();
  if (!/^\d+$/.test(ticks)) return null; // not the shape we can byte-compare
  let boot;
  try {
    boot = _readFile('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  } catch {
    boot = '';
  }
  return boot ? `linux:${boot}:${ticks}` : null;
}

// plan 4087 T0/T1 (S8's own measurement nearly died to this): rotation used to DISCARD every line
// before the truncation point, so the journal's real retention was whatever fit in
// JOURNAL_ROTATE_BYTES — measured ~1-2 days under normal load (see the ledger line
// `coord-op-journal-truncates-in-place-so-no-multi-day-measurement-is-possible`, 2026-08-05). Now
// the pre-rotation content is appended to a DAILY file beside the live journal
// (coord-op-journal-YYYY-MM-DD.jsonl, dated by the day rotation happens, in the same dir as `p`)
// before the live file is truncated to its tail — a week of ops survives across many rotations, and
// the live file's tail contract (readCoordOpJournal / heal-main's openCoordOps fold) is unchanged.
// Exported so a stats script (T0) or a test can point at the archive directly. Best-effort like
// every journal write — an archive failure must never block the live rotation, and journalCoordOp's
// own outer try/catch means neither can ever throw into the op being journaled.
//
// plan 4087 round-4 review (keys c67d42/00ed01/5840c6/4ef78b/3a6139): archiving used to copy the
// WHOLE pre-rotation file, then truncate the live file to its own last JOURNAL_KEEP_LINES lines —
// so the kept tail existed in BOTH places at once, and every reader needed an ever-more-clever
// overlap trim to avoid double-counting it (three review rounds of that trim each found a new edge
// case it missed). The fix is at the SOURCE: archive only the lines being REMOVED (everything
// before the kept tail), never the tail itself. With that, "every archive, oldest first, then the
// live file" is the exact history with no line ever appearing twice — the reader needs no
// dedup logic at all (see collectJournalEntries's own header, coord-op-stats.mjs).
//
// Not atomic across its two writes (append-to-archive, then rewrite-live) — a crash in between
// leaves the removed lines archived AND still sitting in the (not-yet-truncated) live file, so the
// NEXT rotation would archive them a second time. That is a DUPLICATE, never a LOSS: the order is
// chosen deliberately so the failure mode is the recoverable direction. No repair machinery is
// added for that window — a duplicate is cheap to tolerate and the crash window itself is tiny.
// plan 4087 round-3 review (finding 3, key c69e0c) — the ONE place that splits a journal path
// into "everything before the extension" and "the extension itself" (the dot plus whatever
// follows it, or '' when there is none). `coordOpJournalDailyPath` and `coordOpJournalArchiveRegex`
// both derive from this instead of each re-deciding independently how to handle a custom journal
// path that doesn't end in `.jsonl` — before this they disagreed: the writer appended the dated
// suffix with NO `.jsonl` for such a path (`${p}-${dated}`) while the reader's regex still
// required a trailing `.jsonl` unconditionally, so a custom `--journal` path's archives were
// written under one name and matched under another and never found.
function splitJournalPathExt(p) {
  const m = /\.[^./\\]+$/.exec(p); // trailing "." + non-separator chars, e.g. ".jsonl"
  return m ? { stem: p.slice(0, -m[0].length), ext: m[0] } : { stem: p, ext: '' };
}

export function coordOpJournalDailyPath(p, { now = () => new Date() } = {}) {
  const dated = now().toISOString().slice(0, 10);
  const { stem, ext } = splitJournalPathExt(p);
  return `${stem}-${dated}${ext}`;
}

// plan 4087 round-2 review (finding: archive naming duplicated) — the ONE definition of "does
// this filename match `journalPath`'s daily-archive convention", shared by the writer
// (coordOpJournalDailyPath, immediately above) and the reader (coord-op-stats.mjs's
// listArchiveJournalPaths). Previously the reader reimplemented this regex by hand, on the
// reasoning that a read-only journal reporter should keep its import surface to node builtins
// plus `coordOpJournalPath`; that reasoning still holds for the WRITE-side machinery in this
// file, but not for a second copy of a string convention the writer already owns — two copies of
// a filename pattern is exactly the drift class this file's other "ONE definition" comments
// (isTransientIndexWrite, STASH_LIST_ARGS, …) exist to prevent. Takes the live journal PATH (not
// the dir), matching `coordOpJournalDailyPath`'s own input shape, and shares the same
// `splitJournalPathExt` split so the two can never describe two different filenames for the
// same journal path again (round-3 review, finding 3).
export function coordOpJournalArchiveRegex(journalPath) {
  const { stem, ext } = splitJournalPathExt(basename(journalPath));
  const escapedStem = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const escapedExt = ext.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escapedStem}-\\d{4}-\\d{2}-\\d{2}${escapedExt}$`);
}

function rotateCoordOpJournal(
  p,
  { _readFileSync = readFileSync, _appendFileSync = appendFileSync } = {},
) {
  let full;
  try {
    full = _readFileSync(p, 'utf8');
  } catch {
    return; // can't read what's there — nothing to archive, leave rotation to the caller's own catch
  }
  const allLines = full.split('\n').filter(Boolean);
  // `slice(0, -JOURNAL_KEEP_LINES)` degrades to `slice(0, 0)` (empty) when there are fewer than
  // JOURNAL_KEEP_LINES lines total — nothing removed, the whole file is the kept tail — for free,
  // via plain JS negative-index clamping.
  const removed = allLines.slice(0, -JOURNAL_KEEP_LINES);
  const tail = allLines.slice(-JOURNAL_KEEP_LINES);
  try {
    if (removed.length) _appendFileSync(coordOpJournalDailyPath(p), removed.join('\n') + '\n');
  } catch {
    /* best-effort — losing the daily archive must never block the live-file truncation below */
  }
  // Archive-then-truncate, deliberately: a crash between these two writes leaves `removed` both
  // archived AND still present in the (un-truncated) live file, so a later rotation archives it a
  // SECOND time — a tolerable duplicate, never a loss. See this function's header comment.
  writeFileSync(p, tail.join('\n') + '\n');
}

export function journalCoordOp(mainDir, entry, { path } = {}) {
  try {
    // `path` lets a caller that journals repeatedly (start + done/error)
    // resolve the git-common-dir ONCE instead of re-spawning rev-parse per line.
    const p = path || coordOpJournalPath(mainDir);
    const line =
      JSON.stringify({
        ts: new Date().toISOString(),
        pid: process.pid,
        host: hostname(),
        ...entry,
      }) + '\n';
    try {
      if (statSync(p).size > JOURNAL_ROTATE_BYTES) rotateCoordOpJournal(p);
    } catch {
      /* no journal yet */
    }
    appendFileSync(p, line);
  } catch {
    /* best-effort — journaling must never break the op */
  }
}

// Parsed journal entries, oldest first; corrupt lines are skipped. Read-only (heal-main).
export function readCoordOpJournal(mainDir) {
  try {
    return readFileSync(coordOpJournalPath(mainDir), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

// plan 2435 item 2: a SHORT, bounded classification token for an error-phase journal entry.
// The journal's whole value is being minable after the fact, but until now an `error` line carried
// only {ts,pid,host,tool,token,phase} — so the failure signature item 2 needs to measure ("a
// coordWrite that exhausted its 8 attempts claiming origin kept advancing, while origin was in fact
// quiet") was indistinguishable from every other error line. This is deliberately a fixed VOCABULARY
// rather than the error text: journal lines are appended on every op and the file rotates at 256KB,
// so an unbounded message would shrink the retained window (already only ~17h) and could leak a
// path into a file that is never scrubbed. Forward-only — readCoordOpJournal skips unknown keys, and
// every historical line simply has no `reason`.
export function coordErrorReason(e) {
  if (!e) return 'unknown';
  if (e.pushUnverified) return 'push-unverified';
  if (e.pushRefused) return 'push-refused';
  if (e.pushTimeout) return 'push-timeout';
  if (e.coordContention) return 'lock-contention';
  // Keyed on a STRUCTURED flag coordWrite sets, NEVER on the message text (review 2026-07-26,
  // finding 6): "blocked after N attempts — origin/master kept advancing" was not unique to
  // coordWrite, and a text match once labelled other tools' exhaustions `exhausted-nonff` and
  // polluted the very signature this field exists to measure.
  if (e.coordWriteExhausted) return 'exhausted-nonff';
  const out = errText(e);
  if (isNonFastForward(e)) return 'non-ff';
  if (isMetadataCorruption(out)) return 'metadata-corruption';
  if (LOCK_RX.test(out) || isTransientIndexWrite(out)) return 'transient-git-lock';
  return 'other';
}

// plan 4249 T1: the non-ff retry loop behind move-plan and every stamp-<axis> tool. It used to
// re-run the producer (fetch + ff) IMMEDIATELY after a rejection, so two sessions racing for master
// re-collided on the very next round and the 5-attempt budget burned in a few seconds of lockstep
// ("push still rejected after 5 attempts", the 4248 move). It now waits pushRetryDelayMs between
// attempts — see that helper for the schedule and its worst case. The wait is SYNCHRONOUS on
// purpose: this function has no `await`, so its whole loop runs inside the caller's synchronous
// critical section (move-plan's COORD_MAIN_DIR window); an awaited timer
// would hand control back mid-loop. `sleep` / `delayMs` are test seams (no real timers in tests).
export async function withRetry(
  producer,
  pushFn,
  { max = 5, sleep = sleepSync, delayMs = pushRetryDelayMs } = {},
) {
  let lastErr;
  for (let attempt = 1; attempt <= max; attempt++) {
    if (attempt > 1) sleep(delayMs(attempt - 2));
    const payload = producer();
    try {
      return pushFn(payload);
    } catch (e) {
      if (!e.nonFastForward) throw e;
      lastErr = e;
    }
  }
  const err = new Error(`coord-git: push still rejected after ${max} attempts`);
  err.cause = lastErr;
  throw err;
}

export const COORD_TRAILER = 'Coord-Write';

// Jittered exponential backoff (ms) to DESYNC the parallel-session herd: synchronized
// fixed-delay retries collide forever; jitter spreads them. Returns 50–100% of the
// capped exponential so two waiters waking on the same lock-clear rarely re-collide.
// `random` is a test seam (plan 4249 T1): inject it to pin the jitter without real randomness.
export function backoffMs(attempt, { base = 150, cap = 2000, random = Math.random } = {}) {
  const exp = Math.min(cap, base * 2 ** attempt);
  return Math.floor(exp / 2 + random() * (exp / 2));
}

// plan 4249 T1: the schedule withRetry above waits on between a non-ff rejection and the next
// round. backoffMs's equal jitter over base 200 ms doubling to a 1000 ms cap: gap k (0-based)
// waits in [min(1000, 200*2^k)/2, min(1000, 200*2^k)), i.e. 100-200, 200-400, 400-800, then
// 500-1000 ms for every later gap. Worst case: withRetry's 5 attempts = 4 gaps ≤ 2.4 s total
// (expected ~1.8 s). Why these numbers: a master push holds origin for roughly one round trip
// (~1-3 s), so the first gaps only need to DESYNC two racers (jitter), not outwait a whole push;
// and the cap stays at 1 s because every waited second is a second a sibling (or a land at the
// queue head) queues behind a bookkeeping push. Only the non-ff path ever waits; a clean push
// costs nothing.
export const PUSH_RETRY_BACKOFF = Object.freeze({ base: 200, cap: 1000 });
export function pushRetryDelayMs(gap, { random = Math.random } = {}) {
  return backoffMs(gap, { ...PUSH_RETRY_BACKOFF, random });
}

// plan 1578: generalize the plan-1508 "did the push actually reach origin" guarantee — which
// landed as a one-off post-hoc check bolted onto done-worktree's closeOut (verifyCloseOutOnOrigin)
// — into the shared publish seam (publishToRef, behind coordWrite) so EVERY coord-write caller
// inherits it with no per-tool code. A local `git push` returning success only proves OUR process
// believes the ref update happened, so a silent partial push
// or a racing clobber is invisible to the caller otherwise (the plan-1384 ~2.5h
// ARCHIVED_PLAN_ACTIVE_ROW drift this generalizes). Checks the CHEAP primitive first — `git
// ls-remote origin <ref>` (a genuine network round-trip against origin, not our local
// tracking-ref) — and only falls back to a fetch + `merge-base --is-ancestor` when the remote sha
// differs from ours, which correctly tolerates the benign race where a SIBLING pushed further
// while we were mid-flight (our commit is still an ancestor of the new tip, not necessarily the
// tip itself). Throws loudly, tagged `.pushUnverified`, on genuine non-reachability — never
// silently returns success. Per the plan-1508 diagnosis: the realistic failure mode is a
// git-level crash (fork()/index.lock family) killing the process BEFORE this even runs, which no
// in-process check can catch either way — this guards the silent-partial-push / racing-clobber
// class specifically, and converts either failure mode into a caller-visible nonzero exit. `_git`
// is the test seam (see coord-git.test.mjs's fake-push fixture, which intercepts only the `push`
// verb so this function's own git calls hit a REAL bare origin).
// review fix: the shared shape behind assertPushReachedOrigin's 4 throw sites — a `.pushUnverified`
// error, optionally carrying `.cause`. Factored out so the message text (byte-identical to before)
// is the only thing each call site varies.
function throwPushUnverified(message, cause) {
  const err = new Error(message);
  err.pushUnverified = true;
  if (cause !== undefined) err.cause = cause;
  throw err;
}

// plan 2393: `sha` pins WHICH commit is being verified. HEAD is the wrong answer whenever the
// pushed commit was never checked out (publishToRef builds it in object space), so every
// publishing caller pins it; callers that pin nothing keep the old HEAD read.
// The ONE parse of a pushspec's destination ref ('master' → 'master'; 'HEAD:master' → 'master';
// '<sha>:refs/heads/master' → 'refs/heads/master'). Extracted (review 2026-07-25) so a push
// target and this verify's ls-remote target can never drift apart.
export function remoteRefOf(pushSpec) {
  return pushSpec.includes(':') ? pushSpec.split(':')[1] : pushSpec;
}

// plan 2580: `label` names the CALLER in every diagnosis (publishToRef passes its own), so a
// push-verify failure points at the tool that actually failed. Defaults to the historical
// "coordWrite" so the direct unit-test call sites are unchanged.
export function assertPushReachedOrigin(
  mainDir,
  pushSpec,
  env,
  { _git = git, sha: pinned, label = 'coordWrite' } = {},
) {
  const remoteRef = remoteRefOf(pushSpec);
  const sha = (pinned || _git(mainDir, ['rev-parse', 'HEAD'], { env })).trim();
  let remoteLine;
  try {
    remoteLine = lsRemoteTimed(mainDir, remoteRef, { _git }).trim();
  } catch (e) {
    throwPushUnverified(
      `${label}: pushed ${sha.slice(0, 9)} but could not verify it reached origin/${remoteRef} ` +
        `(ls-remote failed: ${errText(e)}) — treating as UNVERIFIED, never silent success.`,
      e,
    );
  }
  if (!remoteLine) {
    throwPushUnverified(
      `${label}: pushed ${sha.slice(0, 9)} to origin/${remoteRef} but origin reports NO such ref ` +
        `— the push did not reach origin.`,
    );
  }
  const remoteSha = remoteLine.split('\t')[0].trim();
  if (remoteSha === sha) return; // exact match — the common case, zero extra round-trips
  // Remote tip differs from ours: could be a sibling that pushed PAST us in the gap between our
  // push and this ls-remote (benign — our commit is still an ancestor), or our push genuinely
  // never landed. `merge-base --is-ancestor` needs the remote's objects locally, so fetch first.
  try {
    gitWithLockRetry(mainDir, ['fetch', '--quiet', 'origin', remoteRef], { env, _git });
  } catch (e) {
    throwPushUnverified(
      `${label}: pushed ${sha.slice(0, 9)} but could not fetch origin/${remoteRef} (now reported ` +
        `at ${remoteSha.slice(0, 9)}) to verify reachability: ${errText(e)}.`,
      e,
    );
  }
  if (!isAncestorRef(mainDir, sha, `origin/${remoteRef}`, { env, _git })) {
    throwPushUnverified(
      `${label}: pushed ${sha.slice(0, 9)} but origin/${remoteRef} (now at ${remoteSha.slice(0, 9)}) ` +
        `does NOT contain it — the push did not reach origin (or was silently clobbered). This is ` +
        `the plan-1384/1508 failure class, generalized to every coord land caller (plan 1578).`,
    );
  }
}

// ── plan 5400 Phase 1: the object-level publish primitive ─────────────────────────────────────
// publishToRef builds the commit it pushes entirely in OBJECT space: the remote tip is read into a
// PRIVATE index (a temp file named by GIT_INDEX_FILE, never the repo's own index), each changed
// path is written as a blob and staged into that private index, `write-tree` + `commit-tree -p
// <tip>` make the commit, and the push is a compare-and-swap (`--force-with-lease=<ref>:<tip>`).
// It never touches a working tree, the repo's index, a stash or a lock file, so a kill at any
// point leaves nothing behind but unreferenced objects the next default-expiry `git gc` collects.
//
// Per path the caller's content is judged against the commit it read from (`base`):
//   - tip blob == base blob (both absent counts) → the caller's content is taken as is;
//   - otherwise `git merge-file` over (base, tip, caller) merges the two edits; a conflict returns
//     `{ ok: false, conflict: [paths] }` and pushes nothing. A delete whose tip blob moved is a
//     conflict; a delete of a path the tip no longer has is already done.
// `expectedTip` turns the merge off for callers whose content is only valid on one tip: a fetched
// tip that differs refuses with `{ ok: false, refused: 'expected-tip', tip }` before anything is
// built. A lease rejection (a sibling pushed between our fetch and our push) rebuilds from the
// fetch, jittered, bounded by `attempts`; exhaustion throws with `.publishExhausted`.
//
// A push origin answers with a bare "failed" (isBareRemoteFailure: no reason given) is retried by
// the same loop, at most PUBLISH_ATTEMPTS times in one publish, also under a `deadlineMs`. Such a
// push may have ARRIVED all the same, so each next attempt, and the end of a publish that gives up
// for whatever reason, first asks whether origin carries one of those commits: if so the publish
// succeeded and nothing is written twice. "failed" to the last try throws tagged `.pushRefused`.
//
// Two push failures are NOT contention and never retry:
//   - a PERMANENT refusal (a pre-receive hook decline, a protected branch, an auth or permission
//     error, any reason not known to pass: isPermanentPushRefusal) throws at once with git's own
//     message, tagged `.pushRefused`;
//   - a push that outlives `pushTimeoutMs` (COORD_PUSH_TIMEOUT_MS) is killed with its process
//     tree. A killed push is ambiguous (the commit may have landed before the kill), so origin is
//     asked: if it carries the sha the publish succeeded, else it throws tagged `.pushTimeout`.
// Any other push error throws straight out.
//
// `mutate(treeReader)` is the generated-doc seam: it runs on EVERY attempt against the tip being
// built on (a `treeReaderAt` view of that tip plus `treeReader.tip`; `read(path)` → string | null,
// `readBuffer`, `exists`, `list`, `prefetch`) and returns a changes map applied after `changes`;
// its paths are tip-based by construction, so they are never merged.
//
// Content is hashed with `--path=<path>` so the repo's clean filters and eol rules apply exactly as
// `git add` would apply them (a CRLF working-tree copy on Windows becomes the LF blob). The
// merge's caller side is that filtered blob read back, never the raw buffer, so all three merge
// inputs are in repo form and the merged result is hashed with `--no-filters`.
//
// Formatting is applied to the merged candidate tree before commit-tree (plan 5440).
// `formatted` reports paths whose merged bytes the transform changed.
export const PUBLISH_ATTEMPTS = 8;

// plan 4136 E5, carried into the primitive by plan 5400: the deadline on one coord push.
// The coord-op journal's push samples (n=109) read p50 4.2s, p95 10.1s, p99 23.2s, max 26.4s;
// 120 s sits well above the observed max without letting a wedged push hang a coord tool forever.
// claim-plan.mjs imports it for its own ref pushes.
export const COORD_PUSH_TIMEOUT_MS = 120_000;

const NAMED_REFUSAL_RX =
  /hook declined|protected branch|permission to \S+ denied|permission denied|access denied|authentication failed|could not read username|the requested url returned error: 40[13]/i;

// plan 8480: origin rejected the push with the single word "failed" and nothing else that names a
// reason (`! [remote rejected] <src> -> <dst> (failed)`; seen 2026-11-07 and twice on 2026-12-05,
// each time the same command worked when run again). Narrow on purpose: every rejected ref carries
// that bare word, no known refusal is named anywhere, and there is no `remote: error:` line, which
// is where a server prints its reason.
export function isBareRemoteFailure(e) {
  const out = errText(e);
  const rejected = out.split('\n').filter((line) => /\[remote rejected\]/i.test(line));
  return (
    rejected.length > 0 &&
    rejected.every((line) => /\s\(failed\)\s*$/.test(line)) &&
    !NAMED_REFUSAL_RX.test(out) &&
    !/^\s*remote:\s*error:/im.test(out)
  );
}

// A push refusal that no amount of re-fetching can cure: the server ran a hook that said no, the
// branch is protected, the credentials are refused, or it gave a reason nobody here knows. Lease
// and race rejections (stale info, non-fast-forward, fetch first, a server-side ref lock) are
// contention and stay retryable, so they are excluded first; so is a rejection that gives no
// reason at all (isBareRemoteFailure).
export function isPermanentPushRefusal(e) {
  const out = errText(e);
  if (
    /stale info|non-fast-forward|fetch first|cannot lock ref|failed to update ref|incorrect old value/i.test(
      out,
    )
  ) {
    return false;
  }
  if (isBareRemoteFailure(e)) return false;
  return /\[remote rejected\]/i.test(out) || NAMED_REFUSAL_RX.test(out);
}

const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

function slashPath(p) {
  return String(p).replace(/\\/g, '/');
}

function toContentBuffer(content) {
  return Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
}

// One `ls-tree -z` per commit for every path at once: Map<path, { mode, type, sha }>.
function treeEntriesAt(repoDir, commit, paths, { env, _git }) {
  const map = new Map();
  if (!commit || !paths.length) return map;
  const out = String(_git(repoDir, ['ls-tree', '-z', commit, '--', ...paths], { env }) ?? '');
  for (const rec of out.split('\0')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const [mode, type, sha] = rec.slice(0, tab).split(' ');
    map.set(rec.slice(tab + 1), { mode, type, sha });
  }
  return map;
}

function readBlob(repoDir, sha, { env, _git }) {
  return Buffer.from(_git(repoDir, ['cat-file', 'blob', sha], { env, encoding: 'buffer' }));
}

function hashBlob(repoDir, buf, { env, _git, path, filters = true }) {
  const args = ['hash-object', '-w', '--stdin', filters ? `--path=${path}` : '--no-filters'];
  return String(_git(repoDir, args, { env, input: buf })).trim();
}

// `git merge-file -p <current=tip> <base> <other=caller>` over three temp files. Exit 0 = clean;
// any other exit (a conflict count, or git refusing a binary file) is a conflict: nothing pushes.
function mergeFileContents(repoDir, tmp, n, { baseBuf, tipBuf, oursBuf }, { env, _git }) {
  const f = (k) => join(tmp, `merge-${n}-${k}`);
  writeFileSync(f('tip'), tipBuf);
  writeFileSync(f('base'), baseBuf);
  writeFileSync(f('ours'), oursBuf);
  try {
    const out = _git(
      repoDir,
      [
        'merge-file',
        '-p',
        '-L',
        'tip',
        '-L',
        'base',
        '-L',
        'caller',
        f('tip'),
        f('base'),
        f('ours'),
      ],
      { env, encoding: 'buffer' },
    );
    return { merged: Buffer.from(out) };
  } catch (e) {
    if (Number.isInteger(e?.status) && e.status !== 0) return { conflict: true };
    throw e;
  }
}

// Does `tip` contain `sha`? Unlike isAncestorRef, a git error is thrown and never read as "no": the
// publish loop writes again on a "no".
function commitContains(repoDir, tip, sha, { env, _git }) {
  if (!tip) return false;
  if (tip === sha) return true;
  try {
    _git(repoDir, ['merge-base', '--is-ancestor', sha, tip], { env });
    return true;
  } catch (e) {
    if (e?.status === 1) return false;
    throw e;
  }
}

// A push that certainly lost a race: another writer moved the ref between our read and our push.
// Narrower than what the publish loop retries, which also covers rejections with unclear reasons.
function isLostRace(e) {
  return isStaleInfo(e) || /non-fast-forward|fetch first/i.test(errText(e));
}

function isMissingRemoteRef(e) {
  return /couldn't find remote ref/i.test(errText(e));
}

// plan 5400: a read-only view of ONE commit's tree, with no working tree and no
// index — the reader `publishToRef` hands `mutate`, and the corpus seam (`tree-io.mjs`) coord
// tools read plans/board/INDEX through. Paths are repo-relative with forward slashes.
//
//   read(path)        → utf8 string | null   (null: absent, or not a blob)
//   readBuffer(path)  → Buffer | null
//   exists(path)      → true for a blob OR a tree at that path
//   list(dir, { recursive }) → the BLOB paths directly under `dir` (or every blob below it with
//                       `recursive`), repo-relative, in git's own path order. '' / '.' = root.
//   prefetch(paths)   → warms the blob cache for many paths in ONE `cat-file --batch` spawn (a
//                       corpus read of a few hundred plan files would otherwise spawn per file).
//
// Everything is cached for the reader's lifetime (a commit never changes). A null `commitSha`
// (the ref does not exist yet) is an empty tree. `--full-tree` keeps ls-tree paths root-relative
// whatever `repoDir` is.
// plan 6083: the most characters of directory arguments one prefetch `ls-tree` carries; more
// directories are listed in further batches. 8,191 characters is the cmd.exe command-line limit
// (https://learn.microsoft.com/en-us/troubleshoot/windows-client/shell-experience/command-line-string-limitation),
// the tightest Windows limit a git child can run under; CreateProcess itself allows 32,767.
const PREFETCH_DIR_ARGS_MAX_CHARS = 8191;
export function treeReaderAt(repoDir, commitSha, { _git = git, env = { HUSKY: '0' } } = {}) {
  const sha = commitSha || null;
  const entries = new Map(); // path -> { mode, type, sha } | null (probed absent)
  const listings = new Map(); // `${dir}\0${recursive}` -> path[]
  const listedDirs = new Set(); // directories whose direct entries are all in `entries` (prefetch)
  const blobs = new Map(); // path -> Buffer | null
  const norm = (p) =>
    slashPath(p)
      .replace(/^(\.\/)+/, '')
      .replace(/\/+$/, '');
  const lsTree = (args) => {
    const out = String(_git(repoDir, ['ls-tree', '-z', '--full-tree', ...args], { env }) ?? '');
    const recs = [];
    for (const rec of out.split('\0')) {
      if (!rec) continue;
      const tab = rec.indexOf('\t');
      if (tab < 0) continue;
      const [mode, type, objSha] = rec.slice(0, tab).split(' ');
      const path = rec.slice(tab + 1);
      const e = { mode, type, sha: objSha };
      entries.set(path, e);
      recs.push([path, e]);
    }
    return recs;
  };
  function entryOf(path) {
    if (!sha) return null;
    const p = norm(path);
    if (!p) return { mode: '040000', type: 'tree', sha: null };
    if (entries.has(p)) return entries.get(p);
    const hit = lsTree([sha, '--', p]).find(([q]) => q === p);
    const e = hit ? hit[1] : null;
    entries.set(p, e);
    return e;
  }
  function readBuffer(path) {
    const p = norm(path);
    if (blobs.has(p)) return blobs.get(p);
    const e = entryOf(p);
    const buf =
      e && e.type === 'blob'
        ? Buffer.from(_git(repoDir, ['cat-file', 'blob', e.sha], { env, encoding: 'buffer' }))
        : null;
    blobs.set(p, buf);
    return buf;
  }
  function prefetch(paths) {
    if (!sha) return;
    const want = [...new Set((paths || []).map(norm))].filter(
      (p) => p && !blobs.has(p) && !/[\n\r]/.test(p),
    );
    if (!want.length) return;
    // plan 6083: name each blob by its object id, not by `<commit>:<path>`. git walks the tree
    // again for every path-named line: on 2026-11-13 the 5,928 plan records took 6.4 s by path
    // and 0.73 s by id (one `ls-tree` of their directory: 84 ms). The parent directories are
    // listed once (non-recursive) to learn the ids; a path in a listed directory with no entry
    // is absent, and a path whose directory was not listed keeps the path-named form.
    const parent = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
    const dirs = [...new Set(want.map(parent))];
    const unlisted = dirs.filter((d) => d && !listedDirs.has(d));
    // Batches of directories, each batch's `<dir>/` arguments within the character budget. A
    // single directory longer than the budget is never listed and keeps the path-named form.
    let batch = [];
    let chars = 0;
    const flush = () => {
      if (!batch.length) return;
      lsTree([sha, '--', ...batch.map((d) => `${d}/`)]);
      for (const d of batch) listedDirs.add(d);
      batch = [];
      chars = 0;
    };
    for (const d of unlisted) {
      const cost = d.length + 2; // `<dir>/` plus the separating space
      if (cost > PREFETCH_DIR_ARGS_MAX_CHARS) continue;
      if (chars + cost > PREFETCH_DIR_ARGS_MAX_CHARS) flush();
      batch.push(d);
      chars += cost;
    }
    flush();
    const spec = (p) => {
      if (!listedDirs.has(parent(p))) return `${sha}:${p}`;
      const e = entries.get(p);
      return e && e.type === 'blob' ? e.sha : null;
    };
    const specs = want.map(spec);
    for (let i = 0; i < want.length; i++) {
      if (specs[i] !== null) continue;
      blobs.set(want[i], null); // absent from its listed directory, or not a blob
      if (!entries.has(want[i])) entries.set(want[i], null);
    }
    const asked = want.filter((_, i) => specs[i] !== null);
    if (!asked.length) return;
    const out = Buffer.from(
      _git(repoDir, ['cat-file', '--batch'], {
        env,
        encoding: 'buffer',
        // a Buffer: with `encoding: 'buffer'` a string input would be decoded AS that encoding
        input: Buffer.from(
          specs
            .filter((s) => s !== null)
            .map((s) => `${s}\n`)
            .join(''),
          'utf8',
        ),
      }),
    );
    let pos = 0;
    for (const p of asked) {
      const nl = out.indexOf(0x0a, pos);
      if (nl < 0) break;
      const header = out.subarray(pos, nl).toString('utf8');
      pos = nl + 1;
      if (/ (missing|ambiguous)$/.test(header)) {
        blobs.set(p, null);
        continue;
      }
      const [objSha, type, sizeStr] = header.split(' ');
      const size = Number(sizeStr);
      const body = out.subarray(pos, pos + size);
      pos += size + 1; // content is followed by a LF
      if (type === 'blob') {
        blobs.set(p, Buffer.from(body));
        if (!entries.has(p)) entries.set(p, { mode: '100644', type, sha: objSha });
      } else {
        blobs.set(p, null);
      }
    }
  }
  const listingKey = (d, recursive) => `${d}\0${recursive ? 1 : 0}`;
  // plan 9479: the files of `d` out of a recursive listing this reader already made of `d` or of a
  // folder above it, in the same order; null when there is none. One `ls-tree` took about 0.4 s on
  // the operator's machine (2026-12-30), and the board's stamp walk asked for 19 folders of a tree
  // it had already listed whole.
  function listedUnder(d, recursive) {
    for (let up = d; ; up = up.slice(0, Math.max(0, up.lastIndexOf('/')))) {
      const whole = listings.get(listingKey(up, true));
      if (whole) {
        const prefix = d ? `${d}/` : '';
        return whole.filter(
          (p) => p.startsWith(prefix) && (recursive || !p.includes('/', prefix.length)),
        );
      }
      if (!up) return null;
    }
  }
  function list(dirPath = '', { recursive = false } = {}) {
    if (!sha) return [];
    const d = norm(dirPath);
    const key = listingKey(d, recursive);
    if (listings.has(key)) return [...listings.get(key)];
    const args = [...(recursive ? ['-r'] : []), sha, ...(d ? ['--', `${d}/`] : [])];
    const paths =
      listedUnder(d, recursive) ??
      lsTree(args)
        .filter(([, e]) => e.type === 'blob')
        .map(([p]) => p);
    listings.set(key, paths);
    // Plan 6315: a listing records every entry of the directory (and, recursive, of every
    // directory under it), so a later prefetch there names blobs by id without listing again.
    if (d) {
      listedDirs.add(d);
      if (recursive)
        for (const p of paths) {
          for (let at = p.lastIndexOf('/'); at > d.length; at = p.lastIndexOf('/', at - 1))
            listedDirs.add(p.slice(0, at));
        }
    }
    return [...paths];
  }
  return {
    sha,
    read: (path) => {
      const b = readBuffer(path);
      return b === null ? null : b.toString('utf8');
    },
    readBuffer,
    exists: (path) => {
      const e = entryOf(path);
      return Boolean(e && (e.type === 'blob' || e.type === 'tree'));
    },
    list,
    prefetch,
    // Plan 6315: the object id of the blob at `path` (null when absent or not a blob), from
    // the listing a list() or prefetch() already made, else one ls-tree of that path.
    blobId: (path) => {
      const e = entryOf(path);
      return e && e.type === 'blob' ? e.sha : null;
    },
  };
}

// Plan 6315: the publish TURN. Writers on one machine share one git store, and on a busy
// evening every one of them rebuilt on the same tip and raced to push: one won each round and
// the rest started over, so an unlucky writer lost round after round (12 in a row on
// 2026-11-16; 8 of 15 writes needed 5 to 8 attempts in the five-writer fixture). A writer that
// asks for the turn holds a lock file in the shared git directory for one attempt (read the tip,
// build, push), so writers on this machine take turns instead of racing; a writer elsewhere
// (a cloud drain) still meets the push lease as before. The turn is a speed aid, never the
// guard: the push lease alone keeps every publish correct, so a turn that is skipped, lost or
// set aside wrongly costs at most a retry. It only ever delays: a writer that waited
// PUBLISH_TURN_WAIT_MS goes ahead without it, a holder that died or held it past
// PUBLISH_TURN_STALE_MS is set aside, and a nested publish from the holder's own process
// passes straight through (the outer one then simply rebuilds on the new tip).
// Sources: one plan-store attempt measured 2.7-3.7 s outside fetch and push on the real store
// (plan 6315 timed proof, 2026-11-17, its plan body); a fetch 1.8-2.7 s the same day and 7-19 s
// on the loaded evening of 2026-11-16 (plan 6315 Evidence); the push p99 is 23.2 s and its
// bound COORD_PUSH_TIMEOUT_MS. So 60 s covers the slowest attempt seen (a 19 s fetch, a p99 push
// and the build) with room, and a holder is stale only past the push bound plus that same 60 s.
export const PUBLISH_TURN_WAIT_MS = 60_000;
export const PUBLISH_TURN_STALE_MS = COORD_PUSH_TIMEOUT_MS + PUBLISH_TURN_WAIT_MS;
const turnDirs = new Map();
// What this machine last saw of origin's ref: a sibling's push or fetch moves it.
function trackingAt(repoDir, trackingRef, env, _git) {
  try {
    return String(
      _git(repoDir, ['rev-parse', '--verify', `${trackingRef}^{commit}`], { env }),
    ).trim();
  } catch {
    return null;
  }
}
function publishTurnPath(repoDir, ref, { env, _git }) {
  if (!turnDirs.has(repoDir))
    turnDirs.set(
      repoDir,
      resolve(repoDir, String(_git(repoDir, ['rev-parse', '--git-common-dir'], { env })).trim()),
    );
  return join(turnDirs.get(repoDir), `coord-publish-turn-${ref.replace(/[^A-Za-z0-9._-]/g, '_')}`);
}
// Set aside the holder this waiter judged dead (`judged`, its raw text). The file is first
// renamed to a name only this waiter uses (excl-lock's reapStaleExclusive move, so two waiters
// never both remove it); if what moved is not the judged holder (it was released and a new
// writer took the turn in between), it is linked back, which fails harmlessly if yet another
// writer holds the turn by then.
function setAsideTurn(path, judged, tag) {
  const parked = `${path}.reap-${tag}`;
  try {
    renameSync(path, parked);
  } catch (e) {
    // gone already (a rival set it aside, or its holder released it): the turn is free to try;
    // refused (a scanner holds the file): the caller waits as for a live holder
    return e?.code === 'ENOENT';
  }
  try {
    if (readFileSync(parked, 'utf8') !== judged) linkSync(parked, path);
  } catch {
    // a newer holder exists by now: the lease still keeps both publishes correct
  }
  try {
    unlinkSync(parked);
  } catch {
    // inert and uniquely named: never blocks a later turn
  }
  return true;
}
/** Take this machine's publish turn for `ref`; returns its release (a no-op when not taken). */
export function acquirePublishTurn(
  repoDir,
  ref,
  { env, _git = git, _now = Date.now, waitMs = PUBLISH_TURN_WAIT_MS } = {},
) {
  let path;
  try {
    path = publishTurnPath(repoDir, ref, { env, _git });
  } catch {
    return () => {}; // no shared git directory to meet in: go ahead without a turn
  }
  const started = _now();
  const me = { pid: process.pid, host: hostname(), token: Math.random().toString(36).slice(2) };
  const free = () => {};
  for (let round = 0; ; round++) {
    let taken;
    try {
      taken = tryCreateExclusive(path, JSON.stringify({ ...me, at: _now() }));
    } catch {
      // created but not written (a full disk): remove the empty file so nobody waits on it
      try {
        unlinkSync(path);
      } catch {
        // never created, or already gone
      }
      return free;
    }
    if (taken)
      return () => {
        // Best-effort: a release that cannot read the file (a scanner holds it for a moment) tries
        // twice more after a short pause, and never turns a publish that reached origin into an
        // error; a turn still left behind ages out under the stale rule.
        const mine = (text) => {
          try {
            return JSON.parse(text).token === me.token;
          } catch {
            return false;
          }
        };
        // plan 6577 E9: a 'FAILED' unlink is retried like a throw; three tries, never throws.
        for (let tries = 0; tries < 3; tries++) {
          try {
            if (releaseOwned(path, mine) !== 'FAILED') return;
          } catch {
            /* retried below */
          }
          if (tries < 2) sleepSync(50);
        }
      };
    let text;
    try {
      text = readExclusive(path);
    } catch {
      text = null; // unreadable for a moment (a scanner holds it): look again shortly
    }
    if (text === undefined) continue; // released between our create and our read
    let holder = null;
    try {
      holder = JSON.parse(text);
    } catch {
      holder = null; // being written right now, or torn
    }
    if (holder?.pid === process.pid && holder.host === me.host) return free;
    // A torn holder (its process died between create and write) has only the file's age.
    let at = Number(holder?.at || 0);
    if (!holder && text !== null) {
      try {
        at = statSync(path).mtimeMs;
      } catch {
        continue;
      }
    }
    const dead =
      text !== null &&
      ((holder && holder.host === me.host && isPidAlive({ pid: holder.pid }) === false) ||
        _now() - at > PUBLISH_TURN_STALE_MS);
    if (dead && setAsideTurn(path, text, me.token)) continue;
    if (_now() - started >= waitMs) return free;
    sleepSync(Math.min(250, 20 + round * 10) + Math.floor(Math.random() * 20));
  }
}

export function publishToRef({
  repoDir,
  ref,
  changes = {},
  mutate,
  base,
  message,
  expectedTip,
  preserveFormatting = false,
  allowPlanProjection = false,
  tool,
  attempts = PUBLISH_ATTEMPTS,
  deadlineMs = 0,
  knownTip,
  pushTimeoutMs = COORD_PUSH_TIMEOUT_MS,
  label,
  _git = git,
  _killTree = killProcessTree,
  _now = Date.now,
  _sleep = sleepSync,
  // Plan 6315 task 1: a caller's phase timer (plan-store-ref's timedPhase). Each attempt's steps
  // run through it under one name each, so a slow attempt splits into fetch, read-tree, mutate,
  // the per-path writes, the tree, the push and the check that origin carries it.
  _phase = (_name, fn) => fn(),
  // Plan 6315: take this machine's publish turn for each attempt (see acquirePublishTurn).
  turn = false,
  // An advisory turn between machines, supplied by the caller (plan-store-ref's plansTurn). It
  // only times the tries below; the push lease alone decides what is published. Its methods never
  // throw: `refspecs` ride the fetch of the tip, `ask` hears each lost race, `asked` says a rival
  // wants to go first, `wait` lets it (never while the local turn is held), `close` ends it.
  waitingTurn = null,
}) {
  if (!repoDir) throw new Error('publishToRef: repoDir required');
  if (!ref) throw new Error('publishToRef: ref required');
  if (!message) throw new Error('publishToRef: message required');
  if (!tool) throw new Error('publishToRef: tool required');
  const given = Object.entries(changes || {}).map(([p, c]) => [slashPath(p), c]);
  if (given.length && !base) {
    throw new Error('publishToRef: `base` (the commit the changes were read from) is required');
  }
  // Plan 5540: keep the derived read timeout and coord-op-stats fed at the publish seam.
  const journalPath = coordOpJournalPath(repoDir);
  const startedAt = _now();
  const token = `${process.pid}-${hostname()}-${Math.floor(Math.random() * 1e9)}`;
  journalCoordOp(repoDir, { tool, token, phase: 'start', ref }, { path: journalPath });
  const env = { HUSKY: '0' }; // plan 2604: gitRaw's spawnEnv supplies+scrubs process.env
  const trackingRef = `refs/remotes/origin/${ref}`;
  // Origin's tip right now; null when the ref does not exist there yet.
  const fetchTip = () => {
    const fetchWith = (flags, extra) =>
      gitWithLockRetry(
        repoDir,
        ['fetch', '--quiet', ...flags, 'origin', `+refs/heads/${ref}:${trackingRef}`, ...extra],
        { env, _git },
      );
    try {
      if (waitingTurn) {
        try {
          fetchWith(['--prune'], waitingTurn.refspecs);
        } catch (e) {
          if (isMissingRemoteRef(e)) throw e;
          fetchWith([], []); // the optional ref never decides whether the tip can be read
        }
      } else {
        fetchWith([], []);
      }
      return String(
        _git(repoDir, ['rev-parse', '--verify', `${trackingRef}^{commit}`], { env }),
      ).trim();
    } catch (e) {
      if (!isMissingRemoteRef(e)) throw e;
      return null;
    }
  };
  // plan 8480: the commits whose push origin answered with a bare "failed", each with what its
  // publish reports. One of them may have arrived all the same.
  const failed = [];
  const failedTimes = () => `"failed" ${failed.length} time${failed.length === 1 ? '' : 's'}`;
  const arrivedIn = (tip) => failed.find((c) => commitContains(repoDir, tip, c.sha, { env, _git }));
  let lastAttempt = 0;
  let closed = false;
  const close = (phase, extra = {}) => {
    if (closed) return;
    closed = true;
    journalCoordOp(
      repoDir,
      {
        tool,
        token,
        phase,
        ref,
        attempts: lastAttempt,
        durationMs: _now() - startedAt,
        ...(failed.length ? { remoteFailed: failed.length } : {}),
        ...extra,
      },
      { path: journalPath },
    );
  };
  const arrivedResult = ({ sha, merged, formatted }) => {
    close('done');
    return { ok: true, sha, attempts: lastAttempt, merged, formatted };
  };
  try {
    const who = label || `publishToRef(${tool})`;
    const fullMsg = `${message}\n\n${COORD_TRAILER}: ${tool}`;
    const tmp = mkdtempSync(join(tmpdir(), 'publish-'));
    const idxEnv = { ...env, GIT_INDEX_FILE: join(tmp, 'index') };
    // index.sparse off for the private index: it is never a checkout, so it must never collapse.
    const idx = (args) => ['-c', 'index.sparse=false', ...args];
    let lastErr;
    let lastWasFailed = false;
    // plan 8480 S3: the time limit is there to wait out other sessions, not an origin that keeps
    // answering "failed", so these tries are counted whatever `deadlineMs` says. The bound is the
    // loop's own: 8 tries last about 40 s at the 4.2 s median push (COORD_PUSH_TIMEOUT_MS's note).
    const failedMax = Math.min(attempts, PUBLISH_ATTEMPTS);
    try {
      // plan 6083: `attempts` is the floor; with `deadlineMs` a writer keeps rebuilding on the
      // moving tip until that much time has passed since the publish began, so contention is a
      // wait, never a failure while origin still accepts pushes.
      const more = (attempt) =>
        attempt <= attempts || (deadlineMs > 0 && _now() - startedAt < deadlineMs);
      const leftMs = () => (deadlineMs > 0 ? deadlineMs - (_now() - startedAt) : Infinity);
      let lostRaces = 0; // in a row
      let yielding = false; // a rival goes first: this try waits, then starts over
      let tipKnown = knownTip;
      for (let attempt = 1; yielding || more(attempt); attempt++) {
        if (yielding) {
          _phase('publish.wait', () => waitingTurn.wait({ leftMs: leftMs() }));
          yielding = false;
          tipKnown = null;
        }
        lastAttempt = attempt;
        if (lastWasFailed) {
          // stderr, never stdout: some callers print JSON there
          console.error(
            `${who}: origin answered the push to ${ref} with "failed" and no reason; checking ` +
              `whether it arrived, else trying again (${failed.length} of at most ${failedMax})`,
          );
        }
        if (attempt > 1) _sleep(backoffMs(attempt - 2));
        if (waitingTurn && lostRaces) {
          _phase('publish.ask', () => waitingTurn.ask({ losses: lostRaces, leftMs }));
        }
        const releaseTurn = turn
          ? _phase('publish.turn', () => acquirePublishTurn(repoDir, ref, { env, _git, _now }))
          : null;
        try {
          // 1. fetch + read the tip (null: the ref does not exist on origin yet). plan 6083: a
          // caller that fetched this ref moments ago passes `knownTip`, and attempt 1 builds on it
          // without fetching again; if origin moved, the lease below refuses and attempt 2 fetches.
          let tip = null;
          if (
            attempt === 1 &&
            tipKnown &&
            (!turn || trackingAt(repoDir, trackingRef, env, _git) === tipKnown)
          ) {
            tip = tipKnown;
          } else {
            tip = _phase('publish.fetch', fetchTip);
          }
          // plan 8480: before anything is judged or built on this tip, does it carry a commit
          // whose push was answered "failed"?
          const arrived = arrivedIn(tip);
          if (arrived) return arrivedResult(arrived);
          if (waitingTurn?.asked()) {
            yielding = true;
            attempt -= 1; // nothing was tried
            continue;
          }
          // 2. strict CAS: content valid on one tip only
          if (expectedTip !== undefined && tip !== expectedTip) {
            close('error', { errorClass: 'expected-tip' });
            return { ok: false, refused: 'expected-tip', tip, attempts: attempt };
          }
          // 3. the tip into the private index
          _phase('publish.readTree', () =>
            _git(repoDir, idx(tip ? ['read-tree', tip] : ['read-tree', '--empty']), {
              env: idxEnv,
            }),
          );
          const reader = { ...treeReaderAt(repoDir, tip, { _git, env }), tip };
          const extra = mutate
            ? Object.entries(_phase('publish.mutate', () => mutate(reader)) || {}).map(([p, c]) => [
                slashPath(p),
                c,
              ])
            : [];
          const fromMutate = new Set(extra.map(([p]) => p));
          const all = new Map([...given.filter(([p]) => !fromMutate.has(p)), ...extra]);
          if (ref === 'master')
            assertPlanProjection(reader, Object.fromEntries(all), allowPlanProjection);
          const paths = [...all.keys()];
          // nothing to write (an empty mutate map): a no-op, and never a fresh ref on an absent tip
          if (!paths.length) {
            close('done');
            return { ok: true, noop: true, sha: tip, attempts: attempt, merged: [], formatted: [] };
          }
          // 4. per path: take, merge, or conflict
          const tipE = _phase('publish.entries', () =>
            treeEntriesAt(repoDir, tip, paths, { env, _git }),
          );
          const baseE =
            base === tip
              ? tipE
              : _phase('publish.entries', () => treeEntriesAt(repoDir, base, paths, { env, _git }));
          const merged = [];
          const conflict = [];
          let n = 0;
          _phase(
            'publish.paths',
            () => {
              for (const [path, content] of all) {
                const t = tipE.get(path) || null;
                const b = fromMutate.has(path) ? t : baseE.get(path) || null;
                if ((t && t.type !== 'blob') || (b && b.type !== 'blob')) {
                  conflict.push(path); // a directory where a file is expected: never guessed at
                  continue;
                }
                const tipMoved = (b?.sha || null) !== (t?.sha || null);
                if (content === null || content === undefined) {
                  if (!t) continue; // already absent on the tip
                  if (tipMoved) {
                    conflict.push(path);
                    continue;
                  }
                  _git(repoDir, idx(['update-index', '--force-remove', '--', path]), {
                    env: idxEnv,
                  });
                  continue;
                }
                let sha = hashBlob(repoDir, toContentBuffer(content), { env, _git, path });
                if (t && t.sha === sha) continue; // the tip already carries exactly this content
                if (tipMoved) {
                  if (!t) {
                    conflict.push(path); // modified here, deleted on the tip
                    continue;
                  }
                  const r = mergeFileContents(
                    repoDir,
                    tmp,
                    n++,
                    {
                      baseBuf: b ? readBlob(repoDir, b.sha, { env, _git }) : Buffer.alloc(0),
                      tipBuf: readBlob(repoDir, t.sha, { env, _git }),
                      oursBuf: readBlob(repoDir, sha, { env, _git }),
                    },
                    { env, _git },
                  );
                  if (r.conflict) {
                    conflict.push(path);
                    continue;
                  }
                  sha = hashBlob(repoDir, r.merged, { env, _git, path, filters: false });
                  merged.push(path);
                }
                const mode = t?.mode || '100644';
                _git(
                  repoDir,
                  idx(['update-index', '--add', '--cacheinfo', `${mode},${sha},${path}`]),
                  {
                    env: idxEnv,
                  },
                );
              }
            },
            `paths=${paths.length}`,
          );
          if (conflict.length) {
            close('error', { errorClass: 'conflict' });
            return { ok: false, conflict, tip, attempts: attempt };
          }
          // 5. tree + commit
          const rawTree = _phase('publish.writeTree', () =>
            String(_git(repoDir, idx(['write-tree']), { env: idxEnv })).trim(),
          );
          // Record stores carry their own serialized policy and preserve imported source bytes.
          // Repository publications retain the committed-tree formatter by default.
          const tree = preserveFormatting
            ? rawTree
            : formatTree(repoDir, { tree: rawTree, base: tip || EMPTY_TREE_SHA, paths });
          const formatted =
            tree === rawTree
              ? []
              : String(
                  _git(
                    repoDir,
                    ['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', rawTree, tree],
                    { env },
                  ),
                )
                  .split('\0')
                  .filter(Boolean);
          const tipTree = tip
            ? String(_git(repoDir, ['rev-parse', `${tip}^{tree}`], { env })).trim()
            : EMPTY_TREE_SHA;
          if (tip && tree === tipTree) {
            close('done');
            return { ok: true, noop: true, sha: tip, attempts: attempt, merged, formatted };
          }
          const sha = _phase('publish.commit', () =>
            String(
              _git(repoDir, ['commit-tree', tree, ...(tip ? ['-p', tip] : []), '-m', fullMsg], {
                env,
              }),
            ).trim(),
          );
          // 6. CAS push: the lease refuses a moved ref, so the non-fast-forward property holds.
          // Bounded: a hung push is killed with its tree after `pushTimeoutMs`.
          try {
            _phase('publish.push', () =>
              boundedGitWithLockRetry(
                repoDir,
                [
                  'push',
                  `--force-with-lease=refs/heads/${ref}:${tip || ''}`,
                  'origin',
                  `${sha}:refs/heads/${ref}`,
                ],
                { env, _git, timeoutMs: pushTimeoutMs, _killTree },
              ),
            );
          } catch (e) {
            if (e?.code === COORD_CHECKOUT_TIMEOUT) {
              // A killed push is ambiguous: the commit may have reached origin before the kill. Ask.
              try {
                assertPushReachedOrigin(repoDir, ref, env, { _git, sha, label: who });
              } catch (verifyErr) {
                const err = new Error(
                  `${who}: push of ${sha.slice(0, 9)} to origin/${ref} did not finish within ` +
                    `${Math.round(pushTimeoutMs / 1000)}s and was killed, and origin does not carry ` +
                    `it. Nothing was published; re-run once the network to origin is healthy.`,
                );
                err.pushTimeout = true;
                err.cause = verifyErr;
                throw err;
              }
              close('done');
              return { ok: true, sha, attempts: attempt, merged, formatted };
            }
            // 7. a bare "failed" and a lease / non-ff rejection rebuild from the fetch; a permanent
            // refusal surfaces at once, and so does anything else
            lastWasFailed = isBareRemoteFailure(e);
            lostRaces = !lastWasFailed && isLostRace(e) ? lostRaces + 1 : 0;
            if (lastWasFailed) {
              failed.push({ sha, merged, formatted });
              lastErr = e;
              if (failed.length >= failedMax) break;
              continue;
            }
            if (isPermanentPushRefusal(e)) {
              const err = new Error(
                `${who}: origin refused the push to ${ref} and a retry cannot change that ` +
                  `(not contention): ${errText(e).trim()}`,
              );
              err.pushRefused = true;
              err.cause = e;
              throw err;
            }
            if (!isNonFastForward(e) && !isStaleInfo(e)) throw e;
            lastErr = e;
            continue;
          }
          // 8. prove origin carries the pinned sha (never trust a local push exit alone)
          _phase('publish.verifyPush', () =>
            assertPushReachedOrigin(repoDir, ref, env, { _git, sha, label: who }),
          );
          close('done');
          return { ok: true, sha, attempts: attempt, merged, formatted };
        } finally {
          releaseTurn?.();
        }
      }
    } finally {
      try {
        rmSync(tmp, { recursive: true, force: true });
      } catch {
        // A landed publish must never fail on temp cleanup.
      }
    }
    const seconds = Math.round((_now() - startedAt) / 1000);
    if (lastWasFailed) {
      const races = lastAttempt - failed.length;
      const err = new Error(
        `${who}: origin answered the push to ${ref} with ${failedTimes()} over ${seconds} s and ` +
          `gave no reason, so the publish stopped` +
          (races ? ` (${races} other tries lost to another session)` : '') +
          `: ${errText(lastErr).trim()}`,
      );
      err.pushRefused = true;
      err.cause = lastErr;
      throw err;
    }
    // Kept on its own as well: coordWrite words its exhaustion itself and carries this along.
    const failedNote = failed.length
      ? ` Origin also answered ${failedTimes()}, with no reason given.`
      : '';
    const err = new Error(
      `${who}: push to origin/${ref} still rejected after ${lastAttempt} attempts` +
        (deadlineMs > 0 ? ` over ${seconds} s` : '') +
        ` — origin kept advancing. Transient contention; re-run.${failedNote}`,
    );
    err.cause = lastErr;
    err.publishExhausted = true;
    err.remoteFailedNote = failedNote;
    throw err;
  } catch (err) {
    // plan 8480: whatever ends this publish, a push answered "failed" may have arrived since.
    if (failed.length) {
      try {
        const arrived = arrivedIn(fetchTip());
        if (arrived) return arrivedResult(arrived);
      } catch (askErr) {
        const note =
          ` It could not be checked whether a push answered "failed" had arrived: ` +
          errSummary(askErr);
        if (err instanceof Error) err.message += note; // `mutate` may throw anything
        if (err?.publishExhausted) err.remoteFailedNote += note;
      }
    }
    const errorClass = err?.pushUnverified
      ? 'pushUnverified'
      : err?.pushRefused
        ? 'pushRefused'
        : err?.pushTimeout
          ? 'pushTimeout'
          : err?.publishExhausted
            ? 'publishExhausted'
            : 'other';
    close('error', { errorClass });
    throw err;
  } finally {
    waitingTurn?.close();
  }
}

export function publishToMaster(opts) {
  return publishToRef({ ...opts, ref: 'master' });
}

function assertPlanProjection(reader, changes, allowPlanProjection) {
  if (allowPlanProjection) return;
  const frozen = frozenProjectionFilter(reader);
  if (!frozen) return;
  for (const path of Object.keys(changes || {})) {
    if (frozen(path)) {
      throw new Error(
        `coordWrite: ${path} is a frozen plan-store projection; use edit-plan / move-plan / board to write the store`,
      );
    }
  }
}

// The coord write cone (plan 5400, finding c01265 / R2-3; fail-closed since the review round 1).
// coordWrite needs exactly one key from coord.config.json, `coordCheckoutExcludedTopLevel`, and
// must not fail a publish because some unrelated field of the config is malformed
// (loadCoordConfig validates every key and throws on the first bad one), so only that key is
// read. A missing config (ENOENT; a sibling repo with none), or a key that is absent or null, is
// the core default `[]` (loadCoordConfig's `merged[key] ?? []`). The cone is a safety check, so
// it fails CLOSED: a config that cannot be read or parsed, a root that is not an object, or a
// key that is not a list of non-empty strings throws instead of publishing unchecked.
function coordConeExcludes(repoDir) {
  const p = join(repoDir, 'coord.config.json');
  const refuse = (why) =>
    new Error(
      `coordWrite: ${p} ${why}, so the coord write cone (coordCheckoutExcludedTopLevel) ` +
        `cannot be checked; refusing the write.`,
    );
  let cfg;
  try {
    cfg = JSON.parse(readFileSync(p, 'utf8'));
  } catch (e) {
    if (e?.code === 'ENOENT') return [];
    throw refuse(`cannot be read or parsed (${e.message})`);
  }
  if (cfg === null || typeof cfg !== 'object' || Array.isArray(cfg)) {
    throw refuse('is not a JSON object');
  }
  const list = cfg.coordCheckoutExcludedTopLevel ?? [];
  if (!Array.isArray(list) || list.some((x) => typeof x !== 'string' || !x.trim())) {
    throw refuse('has a coordCheckoutExcludedTopLevel that is not a list of non-empty strings');
  }
  return list.map((x) => x.replace(/\\/g, '/').replace(/\/+$/, ''));
}

// The coord-doc write (plan 5400). `mutate(reader)` gets a `treeReaderAt` view of the CURRENT
// origin/master tip (plus `reader.tip`) and returns `{ path: content | null }` (null deletes; an
// empty map or null is a no-op). No working tree, no index, no coord-write lock: the caller never
// touches disk, so there is nothing to freshen, revert or serialize.
//
// Retry route: publishToMaster's own `mutate` route. Inside publishToRef every path `mutate`
// returns is judged against the tip it was computed from (base == tip by construction, so it is
// never 3-way merged), and the push is a lease on that same tip — a sibling landing in between is
// a lease rejection, the primitive re-fetches and RE-RUNS `mutate` on the new tip. So `mutate`
// must be idempotent, and a generated doc (INDEX, a board row computed from the corpus) is always
// computed from the exact parent it lands on.
//
// Every path `mutate` returns (each attempt) and every declared `relPaths` entry passes the
// cone check (assertCoordPathInCone over coordConeExcludes). Returns `{ attempts, sha }`, or
// `{ attempts, noop: true, sha }` when nothing changed (sha = the tip). Exhaustion throws with
// `coordWriteExhausted = true` (coordErrorReason: `exhausted-nonff`); a permanent push refusal or
// an origin that answered "failed" to the last try (`pushRefused`), a push timeout (`pushTimeout`)
// and an unverified push (`pushUnverified`) throw straight through, never as contention.
export function coordWrite(
  repoDir,
  {
    mutate,
    message,
    tool,
    attempts = PUBLISH_ATTEMPTS,
    relPaths,
    ref = 'master',
    allowPlanProjection = false,
    _git = git,
    ...publishOpts
  } = {},
) {
  if (!repoDir) throw new Error('coordWrite: repoDir required');
  if (typeof mutate !== 'function') throw new Error('coordWrite: mutate(reader) required');
  if (!message) throw new Error('coordWrite: message required');
  if (!tool) throw new Error('coordWrite: tool required');
  const coneExcludes = coordConeExcludes(repoDir);
  for (const rel of relPaths || []) assertCoordPathInCone(rel, { tool, excludes: coneExcludes });
  const checked = (reader) => {
    const out = mutate(reader);
    if (out == null) return {};
    if (typeof out !== 'object' || Array.isArray(out)) {
      throw new Error(
        `coordWrite(${tool}): mutate must return a { path: content | null } map, got ` +
          `${Array.isArray(out) ? 'an array' : typeof out}`,
      );
    }
    for (const rel of Object.keys(out)) {
      assertCoordPathInCone(rel, { tool, excludes: coneExcludes });
    }
    return out;
  };
  let res;
  try {
    res = publishToRef({
      ...publishOpts,
      repoDir,
      ref,
      mutate: checked,
      allowPlanProjection,
      message,
      tool,
      attempts,
      label: `coordWrite(${tool})`,
      _git,
    });
  } catch (e) {
    if (!e?.publishExhausted) throw e; // hook, auth, network, push-unverified, mutate's own throw
    const what = relPaths?.length ? relPaths.join(',') : tool;
    const err = new Error(
      `coordWrite(${what}) blocked after ${attempts} attempts — origin/${ref} kept advancing. ` +
        `This is NORMAL transient contention; just re-run. If it persists, a sibling push is wedged ` +
        `(check \`git ls-remote origin master\`).${e.remoteFailedNote || ''}`,
    );
    err.cause = e.cause || e;
    err.coordWriteExhausted = true;
    throw err;
  }
  if (!res.ok) {
    // Only a non-blob entry (a directory where a file is written) can conflict on the mutate route.
    throw new Error(
      `coordWrite(${tool}): publish refused on [${(res.conflict || []).join(', ')}] ` +
        `(${res.refused || 'conflict'}) — a path is not a plain file on origin/${ref}.`,
    );
  }
  return res.noop
    ? { attempts: res.attempts, noop: true, sha: res.sha }
    : { attempts: res.attempts, sha: res.sha };
}

// Revert relPaths in `dir` to HEAD, handling BOTH paths that exist in HEAD (restored to their
// committed content) and paths newly created on disk (unstaged and removed from the working tree).
// `git restore -SW --source=HEAD` reverts the tracked ones; a path not in HEAD is then merely
// unstaged, so its working-tree leftover is deleted. Scoped to relPaths — uncommitted work in
// OTHER files is untouched. Caller: wiki-commit, which clears its source checkout's now-published
// page edits so they never ride a worktree branch.
//
// plan 2580: the middle rung (`checkout HEAD`) makes it tolerant of a conflicted (unmerged
// stage-1/2/3) index, and the cleanup loop is what stops a new file surviving the revert.
export function revertPathsToHead(mainDir, relPaths, env) {
  try {
    gitWithLockRetry(
      mainDir,
      ['restore', '--staged', '--worktree', '--source=HEAD', '--', ...relPaths],
      {
        env,
      },
    );
  } catch {
    // A path absent from HEAD makes `restore --source=HEAD` fatal ("pathspec did not
    // match"); fall back to unstaging whatever is staged, then drop new files below.
    try {
      gitWithLockRetry(mainDir, ['checkout', 'HEAD', '--', ...relPaths], { env });
    } catch {
      try {
        gitWithLockRetry(mainDir, ['reset', '-q', '--', ...relPaths], { env });
      } catch {
        /* nothing staged */
      }
    }
  }
  for (const rel of relPaths) {
    let inHead = true;
    try {
      git(mainDir, ['cat-file', '-e', `HEAD:${rel}`], { env });
    } catch {
      inHead = false; // path did not exist at HEAD → it was newly created this attempt
    }
    if (!inHead) {
      const abs = isAbsolute(rel) ? rel : resolve(mainDir, rel);
      if (existsSync(abs)) rmSync(abs, { force: true });
    }
  }
}

export { sleepSync } from './sync-sleep.mjs';
