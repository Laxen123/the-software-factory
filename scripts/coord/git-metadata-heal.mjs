#!/usr/bin/env node
// scripts/coord/git-metadata-heal.mjs — detect + self-heal the recurring NUL-fill corruption
// of shared `.git` metadata text files (plan 1771).
//
// THE CORRUPTION CLASS (3 incidents in one week: 2026-07-07, 07-09, 07-13). A `.git`
// metadata TEXT file — `.git/config`, `refs/remotes/origin/master`, `refs/remotes/origin/HEAD`
// — becomes NUL-filled: plausible size, but all (or a tail of) `\0` bytes. That signature
// (size recorded, data pages never flushed) is the classic NTFS hard-crash zero-fill, not a
// plain process kill (a killed process's page cache survives; only power loss / OS crash / AV
// interference loses flushed-size-but-not-data). Forensic copies of all three incidents live at
// `.git/config.corrupted-backup-2026-07-{07,09,13}` on the main clone. When it hits, EVERY git
// command on the clone dies `fatal: bad config line 1 in file …/.git/config`, and a NUL-filled
// remote-tracking ref additionally makes `git fetch` fail with the deeply misleading
// "did not send all necessary objects" — two steps removed from the cause. Each prior repair
// was manual (session 1618's recipe); this script IS that recipe, made safe and repeatable.
//
// TWO MODES:
//   node scripts/coord/git-metadata-heal.mjs [--detect]   # default — read-only, exit 0 healthy /
//                                                   # exit 1 naming every corrupt file
//   node scripts/coord/git-metadata-heal.mjs --repair     # heal the SAFE subset, surface the rest
//
// THE SAFE-SUBSET LINE (do not move it):
//   - `.git/config` → backed up (forensic copy, the established pattern) then rebuilt from the
//     COMMITTED template `scripts/git-config.template` — never from a sibling repo. Rebuild
//     loses the transient per-worktree `[branch]` upstream blocks, so repair re-derives them
//     from `git worktree list` afterwards (they are pure convenience state).
//   - remote-tracking refs (`refs/remotes/**`) → deleted + re-fetched. They are a cache of
//     origin; deletion is always recoverable.
//   - local heads (`refs/heads/**`), claims refs (`refs/claims/**`), stash, HEAD — SURFACED,
//     NEVER touched. A broken local head needs judgment (recover from origin or reflog);
//     blind deletion could destroy the only pointer to unpushed work.
//
// NO REPO-GIT DEPENDENCE ON THE DETECT PATH. When config is corrupt, every repo-scoped git
// command is dead — so detection resolves the common `.git` dir by walking the filesystem
// itself, and the config parse-check runs `git config --file <path>` from the OS temp dir
// (file-scoped, no repo discovery). Repair runs repo git commands only AFTER the config
// rebuild has made them work again.
//
// WIRED AS AN EARLY GATE: coord-git.mjs's resolveMain + gitWithLockRetry recognise the two
// observed failure wordings (`isMetadataCorruption`) and annotate the error with a pointer
// here, so a session dies with "run git-metadata-heal" instead of the raw confusion.

import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, copyFileSync, existsSync, statSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { atomicWriteTextSync } from './atomic-write.mjs';
import { scriptsFileFrom } from './scripts-anchor.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const TEMPLATE_PATH = scriptsFileFrom('git-config.template', SCRIPT_DIR);

// A healthy loose-ref file is a 40-hex sha or a symref line (refs/remotes/origin/HEAD).
// Anything else — NUL bytes, truncation, empty — is the corruption this script hunts.
const SHA_RX = /^[0-9a-f]{40}\s*$/;
const SYMREF_RX = /^ref: refs\/\S+\s*$/;

const defaultExec = (cmd, args, opts = {}) =>
  execFileSync(cmd, args, { encoding: 'utf8', ...opts });

// Resolve the SHARED `.git` common dir from any checkout (main or linked worktree) WITHOUT
// invoking git — git itself is unusable when config is corrupt. Main checkout: `.git` is a
// directory. Linked worktree: `.git` is a file `gitdir: <private-dir>`, whose `commondir`
// file points (usually relatively) back at the shared `.git`.
export function resolveGitCommonDir(startDir = process.cwd()) {
  let dir = resolve(startDir);
  for (;;) {
    const dotGit = join(dir, '.git');
    if (existsSync(dotGit)) {
      const st = statSync(dotGit);
      if (st.isDirectory()) return dotGit;
      const m = readFileSync(dotGit, 'utf8').match(/^gitdir:\s*(.+?)\s*$/m);
      if (!m) throw new Error(`git-metadata-heal: unparseable .git file at ${dotGit}`);
      const privateDir = resolve(dir, m[1]);
      const commondirFile = join(privateDir, 'commondir');
      if (existsSync(commondirFile))
        return resolve(privateDir, readFileSync(commondirFile, 'utf8').trim());
      return privateDir;
    }
    const parent = dirname(dir);
    if (parent === dir)
      throw new Error(`git-metadata-heal: no .git found walking up from ${startDir}`);
    dir = parent;
  }
}

function walkFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(p, out);
    else if (entry.isFile()) out.push(p);
  }
  return out;
}

// Read-only sweep. Returns findings: { file, rel, kind: 'config'|'head'|'ref',
// remoteTracking, reason }. Empty array === healthy.
export function detectCorruption(commonDir, { _exec = defaultExec } = {}) {
  const findings = [];
  const rel = (p) => relative(commonDir, p).replace(/\\/g, '/');

  // 1. config — the file whose corruption kills every git command on the clone.
  const configPath = join(commonDir, 'config');
  if (!existsSync(configPath)) {
    findings.push({ file: configPath, rel: 'config', kind: 'config', reason: 'missing' });
  } else {
    const buf = readFileSync(configPath);
    if (buf.includes(0)) {
      findings.push({
        file: configPath,
        rel: 'config',
        kind: 'config',
        reason: `NUL bytes (${buf.length} bytes — the crash zero-fill class)`,
      });
    } else {
      // Parse-check via `git config --file` from the OS temp dir: file-scoped, so it works
      // even when the surrounding repo is broken, and never touches repo/global state.
      try {
        const url = _exec('git', ['config', '--file', configPath, '--get', 'remote.origin.url'], {
          cwd: tmpdir(),
        });
        if (!String(url).trim())
          findings.push({
            file: configPath,
            rel: 'config',
            kind: 'config',
            reason: 'remote.origin.url empty',
          });
      } catch {
        findings.push({
          file: configPath,
          rel: 'config',
          kind: 'config',
          reason: 'does not parse (or remote.origin.url missing)',
        });
      }
    }
  }

  // 2. the shared HEAD — same NUL class, but never auto-repaired (a broken MAIN HEAD is
  // heal-main.mjs territory / manual judgment).
  const headPath = join(commonDir, 'HEAD');
  if (existsSync(headPath)) {
    const head = readFileSync(headPath, 'utf8');
    if (!SYMREF_RX.test(head) && !SHA_RX.test(head))
      findings.push({ file: headPath, rel: 'HEAD', kind: 'head', reason: 'not a symref or sha' });
  }

  // 2b. each linked worktree's PRIVATE HEAD (`worktrees/<slug>/HEAD`) — rewritten on every
  // checkout/commit in that worktree, so equally exposed to the crash class, and a session
  // whose own worktree HEAD is corrupt would otherwise get a false "healthy" from the
  // shared-dir sweep (review 1771 [2]). Surfaced only, same judgment line as the shared HEAD.
  const worktreesDir = join(commonDir, 'worktrees');
  if (existsSync(worktreesDir)) {
    for (const entry of readdirSync(worktreesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const wtHead = join(worktreesDir, entry.name, 'HEAD');
      if (!existsSync(wtHead)) continue;
      const content = readFileSync(wtHead, 'utf8');
      if (!SYMREF_RX.test(content) && !SHA_RX.test(content))
        findings.push({
          file: wtHead,
          rel: `worktrees/${entry.name}/HEAD`,
          kind: 'head',
          reason: content.includes('\0') ? 'NUL bytes' : 'not a symref or sha',
        });
    }
  }

  // 3. loose refs. `.lock` files are transient lockfiles owned by other machinery
  // (clear-stale-worktree-lock / coord-git's stale gates) — never judged here.
  const refsDir = join(commonDir, 'refs');
  if (existsSync(refsDir)) {
    for (const f of walkFiles(refsDir)) {
      if (f.endsWith('.lock')) continue;
      const content = readFileSync(f, 'utf8');
      if (SHA_RX.test(content) || SYMREF_RX.test(content)) continue;
      const r = rel(f);
      findings.push({
        file: f,
        rel: r,
        kind: 'ref',
        remoteTracking: r.startsWith('refs/remotes/'),
        reason: content.includes('\0') ? 'NUL bytes' : 'not a 40-hex sha or symref',
      });
    }
  }

  // 4. packed-refs — the same text-metadata class, and on this clone several live refs
  // (origin/staging, tags, older worktree heads) exist ONLY here, invisible to the loose
  // walk above (review 1771 [1]). Valid lines: '# pack-refs with: …' header, '<sha> <ref>',
  // '^<sha>' peeled-tag. Detected but NEVER auto-repaired: the one file mixes local heads
  // (possibly the only pointer to unpushed work) with refetchable remote refs, so any
  // rewrite crosses the safe-subset line.
  const packedRefsPath = join(commonDir, 'packed-refs');
  if (existsSync(packedRefsPath)) {
    const content = readFileSync(packedRefsPath, 'utf8');
    const lineOk = (l) =>
      l === '' || l.startsWith('#') || /^[0-9a-f]{40} \S/.test(l) || /^\^[0-9a-f]{40}\s*$/.test(l);
    if (content.includes('\0') || !content.split('\n').every(lineOk))
      findings.push({
        file: packedRefsPath,
        rel: 'packed-refs',
        kind: 'packed-refs',
        reason: content.includes('\0') ? 'NUL bytes' : 'malformed line',
      });
  }

  return findings;
}

// Crash-safe text replace: atomic-write.mjs's shared hardened core (plan 1778 extracted
// the plan-1771 local mirror into `atomicWriteTextSync` — one implementation, so a
// hardening can never land in the JSON form and miss the config rebuild, or vice versa).

// Forensic-copy name: config.corrupted-backup-YYYY-MM-DD (the established pattern); a
// same-day re-corruption gets a -HHMMSS suffix, and a same-SECOND collision (two sessions
// racing to self-heal) a numeric one — evidence is never overwritten (review 1771 [3]).
function backupPath(configPath, now) {
  const d = now.toISOString().slice(0, 10);
  const base = `${configPath}.corrupted-backup-${d}`;
  if (!existsSync(base)) return base;
  const stamped = `${base}-${now.toISOString().slice(11, 19).replace(/:/g, '')}`;
  let p = stamped;
  for (let i = 2; existsSync(p); i++) p = `${stamped}-${i}`;
  return p;
}

// The transient per-worktree `[branch]` upstream blocks a config rebuild drops, re-derived
// WITHOUT git (still dead until the rebuild lands) from each linked worktree's private HEAD
// symref. Detached (40-hex) or corrupt worktree HEADs are skipped — the latter is surfaced
// by detectCorruption's own worktree-HEAD sweep.
function worktreeBranches(commonDir) {
  const out = [];
  const worktreesDir = join(commonDir, 'worktrees');
  if (!existsSync(worktreesDir)) return out;
  for (const entry of readdirSync(worktreesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const headFile = join(worktreesDir, entry.name, 'HEAD');
    if (!existsSync(headFile)) continue;
    const m = readFileSync(headFile, 'utf8').match(/^ref: refs\/heads\/(.+?)\s*$/);
    if (m) out.push(m[1]);
  }
  return out;
}

// Heal the safe subset of `findings`; surface the rest. Returns { healed, surfaced,
// actions } — `actions` is the human log. `_exec` is a test seam (repair's git calls:
// worktree list, config restore, fetch, set-head).
export function repairCorruption(
  commonDir,
  findings,
  { templatePath = TEMPLATE_PATH, _exec = defaultExec, now = new Date(), _env = {} } = {},
) {
  const healed = [];
  const surfaced = [];
  const actions = [];
  const repoRoot = dirname(commonDir);
  const gitEnv = { ...process.env, ..._env };
  const gitRepo = (args) => _exec('git', ['-C', repoRoot, ...args], { env: gitEnv });

  const configFinding = findings.find((f) => f.kind === 'config');
  if (configFinding) {
    const configPath = join(commonDir, 'config');
    if (existsSync(configPath)) {
      const bak = backupPath(configPath, now);
      copyFileSync(configPath, bak);
      actions.push(`forensic copy: ${bak}`);
    }
    const template = readFileSync(templatePath, 'utf8');
    // Bake the per-worktree `[branch]` upstream stanzas (dropped by the rebuild) into the
    // ONE atomic write — derived git-independently from worktrees/*/HEAD, so no post-hoc
    // `git config` spawns each re-parsing + rewriting the file (every extra rewrite is
    // another torn-write window on the exact file we are healing; review 1771 [6]).
    const branches = worktreeBranches(commonDir).filter((b) => b !== 'master'); // master is in the template
    const stanzas = branches
      .map((b) => `[branch "${b}"]\n\tremote = origin\n\tmerge = refs/heads/${b}\n`)
      .join('');
    atomicWriteTextSync(configPath, template + stanzas);
    actions.push(
      `rebuilt config from committed template ${templatePath}` +
        (branches.length ? ` (+ upstream stanzas for: ${branches.join(', ')})` : ''),
    );
    healed.push(configFinding);
  }

  let deletedRemoteRef = false;
  for (const f of findings) {
    if (f.kind === 'config') continue;
    if (f.kind === 'ref' && f.remoteTracking) {
      rmSync(f.file, { force: true });
      actions.push(`deleted broken remote-tracking ref ${f.rel} (re-fetched below)`);
      healed.push(f);
      deletedRemoteRef = true;
    } else {
      // Local heads / claims refs / stash / HEADs / packed-refs: NEVER auto-touched. A
      // local head (loose or packed) may be the only pointer to unpushed work — recover
      // by hand from origin (`git fetch` + reset the ref to the remote sha) or the reflog.
      surfaced.push(f);
      actions.push(
        `SURFACED (not touched): ${f.rel} — ${f.reason}; recover from origin/reflog by hand`,
      );
    }
  }

  if (configFinding || deletedRemoteRef) {
    try {
      gitRepo(['fetch', 'origin']);
      actions.push('git fetch origin: ok');
      // Covers both a just-deleted corrupt origin/HEAD and one that was already missing.
      if (!existsSync(join(commonDir, 'refs', 'remotes', 'origin', 'HEAD'))) {
        gitRepo(['remote', 'set-head', 'origin', '--auto']);
        actions.push('recreated refs/remotes/origin/HEAD (remote set-head --auto)');
      }
    } catch (e) {
      surfaced.push({
        rel: 'fetch',
        kind: 'fetch',
        reason: `git fetch origin failed after repair: ${e.message}`,
      });
      actions.push(`git fetch origin FAILED — rerun by hand: ${e.message}`);
    }
  }

  return { healed, surfaced, actions };
}

export async function main(argv = process.argv.slice(2)) {
  const repair = argv.includes('--repair');
  const commonDir = resolveGitCommonDir();
  const findings = detectCorruption(commonDir);

  if (!findings.length) {
    console.log(`git-metadata-heal: healthy (${commonDir})`);
    process.exit(0);
  }

  for (const f of findings) console.error(`git-metadata-heal: CORRUPT ${f.rel} — ${f.reason}`);

  if (!repair) {
    console.error(
      'git-metadata-heal: detect-only (rerun with --repair to heal the safe subset: config rebuild from scripts/git-config.template + remote-tracking ref refetch).',
    );
    process.exit(1);
  }

  // GCM_INTERACTIVE/GIT_TERMINAL_PROMPT: never let the repair fetch pop a GUI credential
  // dialog (the plan-810 class). Imported lazily so the detect path stays dependency-free —
  // coord-git is only loadable/relevant once we are actually about to run git.
  const { GIT_NONINTERACTIVE_ENV } = await import('./coord-git.mjs');
  const { healed, surfaced, actions } = repairCorruption(commonDir, findings, {
    _env: GIT_NONINTERACTIVE_ENV,
  });
  for (const a of actions) console.error(`git-metadata-heal: ${a}`);
  console.error(`git-metadata-heal: healed ${healed.length}, surfaced ${surfaced.length}`);
  process.exit(surfaced.length ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
