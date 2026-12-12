#!/usr/bin/env node
// scripts/coord/main-checkout-clean-guard.mjs — Tier 1 of plan 977: keep the shared MAIN
// checkout clean at the harness layer so loose dirt cannot wedge coord/land ops.
//
// Run from scripts/hooks/main-checkout-clean-guard.sh as a PreToolUse
// Edit|Write|NotebookEdit hook (MultiEdit retired 2026-07-15, plan 1862 — the tool
// no longer exists). It DENIES an edit whose file_path resolves INSIDE the
// repo's main checkout (NOT under .claude/worktrees/<slug>/) when the target is a
// NON-allowlisted, NON-gitignored path — i.e. exactly the writes that would dirty
// `git status` and block a sibling's coordWrite / done-worktree land. App code,
// shared/, scripts/, and arbitrary new docs (docs/research/**) must be edited in a
// worktree (/pickup-plan); plan/spec/handoff/INDEX/wiki bookkeeping + .claude config
// stay editable on MAIN (they publish through the coordination tools).
//
// Allow (exit 0, empty stdout) when ANY of:
//   - env CLEAN_MAIN_AUTHORIZED=1            (deliberate one-shot fix on master)
//   - no file_path in the payload            (non-file tool / malformed → fail-open)
//   - the path is under .claude/worktrees/   (worktree edit; ownership = plan 958)
//   - the path is allowlisted (doc/config)   (single shared constant)
//   - the path is gitignored (.scratch/, output/, node_modules/ …; never dirties)
// Otherwise DENY (print the permissionDecision JSON to stdout; always exit 0).
//
// Like worktree-guard.sh / worktree-owner-guard.sh: "deny" is JSON on stdout and the
// process always exits 0; "allow" is empty stdout. No `jq` (an undeclared external
// that fails OPEN when absent — plan 683); the payload is parsed with node, which is
// guaranteed present. Subagents are NOT exempt (a subagent dirtying main is the same
// hazard as its parent doing so; isolation:"worktree" subagents write to agent-*
// worktrees, which match the .claude/worktrees/ exemption anyway).

import { existsSync, statSync } from 'node:fs';
// plan 2615: the shared reader (bounded EAGAIN retry + a temp-file diagnostic). Was a local
// `readFileSync(0)` in a bare catch, which made a Windows read failure indistinguishable from
// empty input — the silent-skip class this plan exists to close. Fail-open shape unchanged.
import { readStdin } from './stdin-read.mjs';
import { execFileSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { classifyAllowlist, movedDocFolder, normalizeRel } from './main-checkout-allowlist.mjs';
import { loadCoordConfig } from './coord-config.mjs';
import { gitRepoIsolatedEnv } from './child-env.mjs';

// Walk up from a file path to the dir containing `.git` (the repo / worktree root).
// Separator-agnostic: normalize to forward slashes FIRST and walk with plain string
// ops, never node's path.dirname (whose backslash handling is platform-dependent and
// flaky under MSYS) — forward-slash paths are valid in fs calls on win32. Works for a
// path that does not exist yet (a Write creating a new file): we test ancestors, never
// the file itself. Returns null (→ caller fails open) if no `.git` is found.
export function repoRootOf(filePath) {
  let dir = normalizeRel(filePath);
  const slash = dir.lastIndexOf('/');
  if (slash >= 0) dir = dir.slice(0, slash); // strip the filename component
  while (dir) {
    if (existsSync(`${dir}/.git`)) return dir;
    const i = dir.lastIndexOf('/');
    if (i < 0) break; // no more separators (e.g. a bare drive "C:")
    dir = dir.slice(0, i);
  }
  return null;
}

// Is `rel` ignored by git in `repoRoot`? check-ignore matches .gitignore patterns
// regardless of whether the path exists, so it is safe for a not-yet-created file.
function isGitIgnored(repoRoot, rel) {
  try {
    execFileSync('git', ['-C', repoRoot, 'check-ignore', '-q', '--', rel], {
      stdio: 'ignore',
      env: gitRepoIsolatedEnv(),
    });
    return true; // exit 0 ⇒ ignored
  } catch {
    return false; // exit 1 ⇒ not ignored (or git error → treat as not ignored)
  }
}

// Is `p` an absolute path? Unix-style ("/…") or a Windows drive-letter path
// ("C:/…", after normalizeRel's backslash→forward-slash pass). A mangled
// scratchpad name (colon stripped or replaced by U+F03A) is neither, so it
// correctly falls through to cwd-resolution below instead of being treated as
// already-rooted.
function isAbsolutePath(p) {
  return p.startsWith('/') || /^[A-Za-z]:/.test(p);
}

// A single flattened filename (no path separators) carrying the signature of the
// path-mangling bug: every `/` and `\` stripped from an absolute scratchpad path,
// with `:` either dropped or replaced by U+F03A (observed across the 2026-07
// auto-park stash accidents — e.g. "C\uF03AUsersOperator...Tempclaude...scratchpaddiff.txt").
// Checked against the BASENAME only (the last `/`-separated segment of `rel`, which
// is repo-root-relative, not cwd-relative): when the payload's cwd is a subdirectory
// rather than the repo root, `rel` carries those leading directory segments, but the
// mangled name is still a single flattened token once they are stripped off.
function isMangledScratchpadName(rel) {
  const basename = rel.includes('/') ? rel.slice(rel.lastIndexOf('/') + 1) : rel;
  if (basename.includes('\uF03A')) return true;
  return /Temp.*claude.*scratchpad/.test(basename);
}

// Project-declared extra 'config' files (coord.config.json mainCheckoutConfigPaths); an unreadable
// config adds nothing, so the guard still fails open on the allowlist side.
function defaultConfigPaths(root) {
  try {
    return loadCoordConfig(root).mainCheckoutConfigPaths;
  } catch {
    return [];
  }
}

// Pure decision (injects isIgnored and repoRootOf so it is unit-testable without
// spawning git or depending on the real ancestor directories). The repo-ancestor
// walk is an environment dependency because it stats each real ancestor for `.git`;
// a test for "no repo anywhere above this path" must state that condition rather
// than hope the machine provides it. In particular, os.tmpdir() is not guaranteed
// to be free of a `.git` ancestor — a real sandbox had `/tmp/.git`.
// `hookRoot` is THIS guard's own checkout root (resolved from import.meta.url in
// main); when given, a file resolving to a DIFFERENT repo root is never blocked.
// `cwd` is the PreToolUse payload's own cwd (optional) — see the resolution note
// below. Returns { allow: true } or { allow: false, rel } — caller renders the deny.
export function decide({
  filePath,
  cleanAuthorized,
  isIgnored,
  hookRoot,
  cwd,
  repoRootOf: repoRootOfFn = repoRootOf,
  configPathsOf: configPathsFn = defaultConfigPaths,
}) {
  if (cleanAuthorized) return { allow: true, reason: 'authorized' };
  if (!filePath) return { allow: true, reason: 'no-path' };
  let norm = normalizeRel(filePath);
  // A relative or slash-less file_path (e.g. a mangled scratchpad name with every
  // separator stripped) has no directory component for repoRootOf to walk, so it
  // fails OPEN below by design (no-repo). Resolve it against the payload's own cwd
  // FIRST — the write actually lands there — so it flows through the normal
  // repo-root/allowlist/gitignore ladder instead of silently escaping
  // classification. A genuinely absolute path is never touched here; a missing cwd
  // leaves the fail-open path unchanged.
  if (cwd && !isAbsolutePath(norm)) {
    norm = `${normalizeRel(cwd).replace(/\/$/, '')}/${norm}`;
  }
  const root = repoRootOfFn(norm);
  if (!root) return { allow: true, reason: 'no-repo' }; // can't classify → fail-open
  const normRoot = normalizeRel(root).replace(/\/$/, '');
  const rel = norm.startsWith(`${normRoot}/`) ? norm.slice(normRoot.length + 1) : norm;
  const worktreePath = process.platform === 'win32' ? rel.toLowerCase() : rel;
  const checkoutPath = process.platform === 'win32' ? normRoot.toLowerCase() : normRoot;
  if (
    /^\.claude\/worktrees\/[^/]+\//.test(worktreePath) ||
    (/\/\.claude\/worktrees\/[^/]+$/.test(checkoutPath) &&
      statSync(`${normRoot}/.git`, { throwIfNoEntry: false })?.isFile())
  ) {
    return { allow: true, reason: 'worktree' };
  }
  // Only protect the checkout this guard belongs to. A file in a DIFFERENT repo (a
  // sibling project like tandapp/ or petfood/, edited from a vetapp session) cannot
  // dirty THIS repo's tree, so never block it — mirrors worktree-guard.sh's
  // cross-repo skip. (No hookRoot → skip the check, e.g. pure-unit decide() tests.)
  if (hookRoot) {
    const hookRootNorm = normalizeRel(hookRoot).replace(/\/$/, '');
    // Windows filesystems are case-insensitive, so a root derived from a
    // differently-cased cwd (e.g. a git-bash/MSYS session reporting "c:/Users/..."
    // against this module's own "C:/Users/...") must still compare equal — never
    // treat that as a different (cross-repo) checkout.
    const same =
      process.platform === 'win32'
        ? normRoot.toLowerCase() === hookRootNorm.toLowerCase()
        : normRoot === hookRootNorm;
    if (!same) return { allow: true, reason: 'cross-repo', rel: norm };
  }
  const movedTo = movedDocFolder(rel);
  if (movedTo) return { allow: false, rel, movedTo };
  if (classifyAllowlist(rel, { configPaths: configPathsFn(root) }) !== 'other')
    return { allow: true, reason: 'allowlisted', rel };
  if (isIgnored(root, rel)) return { allow: true, reason: 'ignored', rel };
  if (isMangledScratchpadName(rel)) return { allow: false, rel, reason: 'mangled-scratchpad' };
  return { allow: false, rel };
}

const DENY_REASON = (rel) =>
  `main-checkout-clean-guard: refusing to edit "${rel}" on the shared MAIN checkout. ` +
  `It must stay clean for coord/land ops — loose dirt wedges a sibling's coordWrite / ` +
  `done-worktree land (the plan-956 / plan-961 incidents). Edit this in a worktree ` +
  `(/pickup-plan), or if it is plan/handoff/spec/wiki bookkeeping commit it immediately ` +
  `via the coord tools (edit-plan.mjs / board.mjs / index.mjs). For a deliberate one-shot ` +
  `fix on master, prefix the session/launch with CLEAN_MAIN_AUTHORIZED=1.`;

const MANGLED_DENY_REASON = (rel) =>
  `main-checkout-clean-guard: refusing to write "${rel}" on the shared MAIN checkout — this ` +
  `is a MANGLED scratchpad path (path separators stripped, ":" dropped or replaced by ` +
  `U+F03A), not a real repo file. The intended target is almost certainly this session's ` +
  `scratchpad (C:\\Users\\<user>\\AppData\\Local\\Temp\\claude\\<repo-slug>\\<session-id>\\scratchpad\\...) ` +
  `— fix the write call to use a real path with separators intact rather than retrying on ` +
  `master. For a deliberate one-shot fix on master, prefix the session/launch with ` +
  `CLEAN_MAIN_AUTHORIZED=1.`;

function runGuard() {
  const raw = readStdin();
  let filePath = '';
  let cwd = '';
  try {
    const j = JSON.parse(raw);
    filePath = String(
      (j && j.tool_input && (j.tool_input.file_path || j.tool_input.notebook_path)) || '',
    ).replace(/\r/g, '');
    // The PreToolUse payload's own cwd (the CLI's cwd when the tool call was issued) —
    // used to resolve a relative/slash-less file_path before classification. Never the
    // hook process's own cwd (which may be spawned from anywhere and reflects nothing
    // about the session).
    cwd = String((j && j.cwd) || '').replace(/\r/g, '');
  } catch {
    /* malformed → empty filePath → fail-open */
  }
  // This guard's own checkout root — the only checkout it protects (cross-repo edits
  // from this session, e.g. into a sibling project, are never blocked). Resolved from
  // the module's own location; MCCG_HOOK_ROOT overrides it (an explicit pin + the
  // test seam, since a spawned hook's import.meta.url is always the real repo).
  const hookRoot = process.env.MCCG_HOOK_ROOT
    ? normalizeRel(process.env.MCCG_HOOK_ROOT)
    : repoRootOf(fileURLToPath(import.meta.url));
  const reason = mainEditDenial(filePath, cwd, hookRoot);
  if (!reason) return;
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: reason,
      },
    }),
  );
}

export function mainEditDenial(filePath, cwd, hookRoot) {
  const cleanAuthorized = process.env.CLEAN_MAIN_AUTHORIZED === '1';
  const res = decide({ filePath, cleanAuthorized, isIgnored: isGitIgnored, hookRoot, cwd });
  if (res.allow) return; // empty stdout = allow
  return res.movedTo
    ? `main-checkout-clean-guard: refusing to edit "${res.rel}". Use "${res.movedTo}" for the moved files.`
    : res.reason === 'mangled-scratchpad'
      ? MANGLED_DENY_REASON(res.rel)
      : DENY_REASON(res.rel);
}

// The exported entry point carries the fail-open contract (any unexpected error → empty stdout,
// exit 0), so the root path-compat shim reproduces it exactly.
export function main() {
  try {
    runGuard();
  } catch {
    // Any unexpected error → fail OPEN (empty stdout): an over-aggressive guard that
    // crashes-to-deny would block legitimate work, which plan 977 calls worse than the bug.
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main());
}
