// Codex transport leaf (plan 5364 Finding 8). Everything that locates, bootstraps (cloud
// self-install + auth + project trust), watches (liveness probe) and spawns the `codex exec`
// CLI lives here, extracted VERBATIM from gpt-review.mjs so the three other callers
// (sol-run.mjs, geo-engines/chatgpt.mjs, project/copy-review.mjs) no longer pull the whole
// review module into their import closure, and an edit to the review pipeline no longer
// widens theirs. gpt-review.mjs imports these names from here AND re-exports them, so an
// importer that still points at gpt-review keeps working.
//
// The cloud login mint and check also resolve the configured cloud account here (plan 7077).
//
// A LEAF: imports only `node:` builtins and coord siblings, and must never import
// gpt-review.mjs (codex-transport.test.mjs reads this file's source to pin that).
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, posix, resolve as resolvePath, win32 } from 'node:path';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { withoutPaidKeys } from './claude-env.mjs';
import { parseEnvFile } from './env-file.mjs';
import { repoRootFrom } from './scripts-anchor.mjs';
import { spawnWithTreeKill, killProcessTree, waitForExit } from './kill-tree.mjs';
import { atomicWriteTextSync } from './atomic-write.mjs';
import { resolveCommonDirPath } from './lock-path.mjs';
import { loadCoordConfig, DEFAULT_CODEX_AUTH_ENV_VAR } from './coord-config.mjs';
import { decodeAuthB64, codexFailureClass, authPayloadReason } from './codex-auth-lib.mjs';
import { isCloudSession } from './session-env.mjs';

export const EFFORT = 'high'; // shared by codex (-c model_reasoning_effort) and the claude -p arm (--effort)
// Derived from homedir() rather than a hardcoded profile path — npm's global-install location
// on win32 is always <home>\AppData\Roaming\npm.
const WIN32_FALLBACK_CODEX = join(homedir(), 'AppData', 'Roaming', 'npm', 'codex.cmd');

function log(msg) {
  console.log(`[gpt-review] ${msg}`);
}

// Parse codex's "tokens used\n<N>" trailer out of its combined stdout/stderr.
export function parseTokensUsed(stdout) {
  const m = String(stdout || '').match(/tokens used\s*\n\s*([\d\s.,]+)/);
  if (!m) return null;
  const digits = m[1].replace(/[^\d]/g, '');
  return digits ? parseInt(digits, 10) : null;
}

// ─── Codex transport ─────────────────────────────────────────────────────────
export function resolveCodexBin() {
  if (process.env.GPT_REVIEW_CODEX_BIN)
    return existsSync(process.env.GPT_REVIEW_CODEX_BIN) ? process.env.GPT_REVIEW_CODEX_BIN : null;
  if (process.platform !== 'win32') return 'codex';
  try {
    const out = execFileSync('where', ['codex.cmd'], { encoding: 'utf8' }).trim().split(/\r?\n/)[0];
    if (out && existsSync(out)) return out;
  } catch {
    /* where failed — fall through to the known-good literal path */
  }
  return existsSync(WIN32_FALLBACK_CODEX) ? WIN32_FALLBACK_CODEX : null;
}

// ─── plan 5588 — which local Codex account a spawn uses ─────────────────────
// One switch, `CODEX_ACCOUNT=<name>`, picks the Codex home every Codex spawn runs under. The
// name is looked up in the account registry (`~/.codex/accounts.json`, `accounts: { name:
// "<folder>" }`, written by the operator's own account launchers) and the spawn gets
// `CODEX_HOME=<folder>` plus `-c cli_auth_credentials_store="file"`, the same pair those
// launchers use, so the CLI reads that folder's own `auth.json`. The switch holds a NAME, never
// a copy of a login: a copied login goes stale when codex refreshes it in place.
//
// Precedence, highest first:
//   1. an explicit, non-empty `CODEX_HOME` in the environment wins and is left exactly as it is
//      (a cloud box, or a window an account launcher opened). `CODEX_ACCOUNT` is then ignored,
//      and the start line says so.
//   2. `CODEX_ACCOUNT` in the process environment. A DEFINED value wins over the env file even
//      when it is empty, so `CODEX_ACCOUNT=` forces the default account for one run.
//   3. the `CODEX_ACCOUNT` line of the env file `coord.config.json` names as
//      `codexAccountEnvFile` (resolved against the MAIN checkout; only that one key is read).
//      A project that names no file, a missing file and a file without the line all mean "no
//      switch". `CODEX_ACCOUNT_ENV_FILE=<path>` in the environment names a different file for
//      one run (a test, a dry check), beating the config. A caller may pass `fileEnv` itself
//      (a test, or a tool showing the file's value); `null` skips the file entirely.
//   4. unset or empty: today's behaviour, byte for byte. No CODEX_HOME, no extra argument.
//
// A named account FAILS LOUDLY, never falls back to the default account: an unreadable or
// malformed registry, a name the registry does not know (the message lists the known names),
// or a folder with no `auth.json` (not signed in) each throw a CodexAccountError.
export const CODEX_ACCOUNT_ENV_VAR = 'CODEX_ACCOUNT';
// Names the switch file for one run, beating coord.config.json's codexAccountEnvFile.
export const CODEX_ACCOUNT_ENV_FILE_VAR = 'CODEX_ACCOUNT_ENV_FILE';
// The launchers' own credential-store pin. Without it the CLI may consult the OS keyring, which
// does not follow CODEX_HOME, and would sign the call in as whichever account the keyring holds.
export const CODEX_FILE_STORE_ARGS = Object.freeze(['-c', 'cli_auth_credentials_store="file"']);

export class CodexAccountError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CodexAccountError';
  }
}

/** The account registry's location. `home` is a parameter so a test never fakes `os.homedir()`. */
export function codexAccountRegistryPath(home = homedir()) {
  return join(home, '.codex', 'accounts.json');
}

/** The Codex home a resolution points at: the account's folder, an explicit CODEX_HOME, or the
 *  CLI's own default `~/.codex`. */
export function codexHomeFor(resolution, home = homedir()) {
  return resolution?.home ?? join(home, '.codex');
}

// The checkout this code runs from. Its coord.config.json names the env file; the file is a
// machine fact, so every caller (gpt-review, sol-run, runCodex, the project tools) shares it.
const OWN_REPO_ROOT = repoRootFrom(dirname(fileURLToPath(import.meta.url)));
const envFilePathCache = new Map();

/**
 * The absolute path of the Codex account env file, or null when the project names none.
 * A relative `codexAccountEnvFile` resolves against the MAIN checkout (a worktree's own root is
 * a different directory); if that lookup fails it throws a CodexAccountError rather than guess.
 * A non-empty `CODEX_ACCOUNT_ENV_FILE` in `env` wins over the config.
 * `config` and `mainCheckout` are seams; the config result is cached per repoRoot because
 * runCodex resolves on every call and the main-checkout lookup spawns git.
 */
export function codexAccountEnvFilePath({
  repoRoot = OWN_REPO_ROOT,
  config,
  mainCheckout,
  env = process.env,
} = {}) {
  const override =
    typeof env[CODEX_ACCOUNT_ENV_FILE_VAR] === 'string'
      ? env[CODEX_ACCOUNT_ENV_FILE_VAR].trim()
      : '';
  if (override) return resolvePath(override);
  const cacheable = config === undefined && mainCheckout === undefined;
  if (cacheable && envFilePathCache.has(repoRoot)) return envFilePathCache.get(repoRoot);
  const rel = (config ?? loadCoordConfig(repoRoot)).codexAccountEnvFile;
  let path = null;
  if (rel && isAbsolute(rel)) {
    path = rel;
  } else if (rel) {
    // Only a configured RELATIVE path needs the main checkout. A failed lookup is loud: falling
    // back to the worktree root would point at a file that does not exist and silently drop the
    // switch. A repo that names no file (null, the default; a cloud box's isolated tool copy)
    // never reaches this lookup.
    const base = mainCheckout === undefined ? resolveCodexTrustRoot(repoRoot) : mainCheckout;
    if (!base) {
      throw new CodexAccountError(
        `coord.config.json names codexAccountEnvFile "${rel}" relative to the main checkout, ` +
          `but the main checkout of ${repoRoot} could not be resolved (git rev-parse ` +
          `--git-common-dir failed); set ${CODEX_ACCOUNT_ENV_FILE_VAR} to an absolute path or fix git`,
      );
    }
    path = resolvePath(base, rel);
  }
  if (cacheable) envFilePathCache.set(repoRoot, path);
  return path;
}

/**
 * ONLY the `CODEX_ACCOUNT` line of an env file, as `{ CODEX_ACCOUNT }` or `{}`. No other key
 * ever leaves the file, so the switch never drags a key file's credentials into a process. A
 * null path or an absent file is `{}`; any other read failure throws a CodexAccountError.
 */
export function readCodexAccountFileEnv(path, readFile = (p) => readFileSync(p, 'utf8')) {
  if (!path) return {};
  let raw;
  try {
    raw = readFile(path);
  } catch (e) {
    if (e?.code === 'ENOENT') return {};
    throw new CodexAccountError(
      `the Codex account env file ${path} could not be read (${e?.code || e?.message})`,
    );
  }
  const value = parseEnvFile(raw)[CODEX_ACCOUNT_ENV_VAR];
  return value === undefined ? {} : { [CODEX_ACCOUNT_ENV_VAR]: value };
}

// Two directory paths name the same folder (case-insensitively on Windows, where the filesystem is).
// Compared by real identity, not spelling: `~` expanded, resolved, and followed through symlinks,
// junctions and 8.3 short names by the real path when the folder exists (the resolved path when it
// does not), so an alias of ~/.codex still reads as the default home.
function sameDirectory(a, b) {
  const identity = (p) => {
    let r = resolvePath(String(p).replace(/^~(?=$|[\\/])/, homedir()));
    try {
      r = realpathSync.native(r);
    } catch {
      /* absent: the resolved path is its identity */
    }
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  return identity(a) === identity(b);
}

function namedAccount(env, fileEnv) {
  if (env[CODEX_ACCOUNT_ENV_VAR] !== undefined) {
    return { name: String(env[CODEX_ACCOUNT_ENV_VAR]).trim(), source: 'process-env' };
  }
  if (fileEnv && fileEnv[CODEX_ACCOUNT_ENV_VAR] !== undefined) {
    return { name: String(fileEnv[CODEX_ACCOUNT_ENV_VAR]).trim(), source: 'env-file' };
  }
  return { name: '', source: 'unset' };
}

/** Copy a child environment without any AI key: Codex runs on the subscription, with no way around it. */
export function stripApiKeys(env) {
  return withoutPaidKeys(env);
}

/**
 * Resolve which Codex account a spawn uses (precedence above). Returns
 *   { account, home, source, env, args, ignoredAccount? }
 * where `env` is a copy of the child environment with every AI key stripped,
 * and `args` the extra codex arguments (empty unless an account was selected).
 * `source` is 'codex-home' | 'process-env' | 'env-file' | 'unset'. Throws CodexAccountError.
 * Only the presence of `<home>/auth.json` is checked; its credentials are never read.
 */
export function resolveCodexAccount({
  env = process.env,
  fileEnv,
  registryPath = codexAccountRegistryPath(),
  readFile = (path) => readFileSync(path, 'utf8'),
  exists = existsSync,
} = {}) {
  const explicitHome = typeof env.CODEX_HOME === 'string' ? env.CODEX_HOME.trim() : '';
  // The env file is opened only when it can matter: neither CODEX_HOME nor a process value decides.
  const fileValues =
    fileEnv !== undefined || explicitHome || env[CODEX_ACCOUNT_ENV_VAR] !== undefined
      ? fileEnv
      : readCodexAccountFileEnv(codexAccountEnvFilePath({ env }));
  const picked = namedAccount(env, fileValues);
  if (explicitHome) {
    return {
      account: null,
      home: explicitHome,
      source: 'codex-home',
      env: stripApiKeys(env),
      args: [],
      ...(picked.name ? { ignoredAccount: picked.name } : {}),
    };
  }
  if (!picked.name)
    return {
      account: null,
      home: null,
      source: 'unset',
      env: stripApiKeys(env),
      args: [],
    };

  const name = picked.name;
  const from = picked.source === 'process-env' ? 'the process environment' : 'the env file';
  const fix = `fix ${CODEX_ACCOUNT_ENV_VAR} (set in ${from}) or the registry`;
  const { account, home } = lookupCodexAccount(name, {
    from,
    fix,
    setting: CODEX_ACCOUNT_ENV_VAR,
    registryPath,
    readFile,
    exists,
  });
  return {
    account,
    home,
    source: picked.source,
    env: stripApiKeys({ ...env, CODEX_HOME: home }),
    args: [...CODEX_FILE_STORE_ARGS],
  };
}

function lookupCodexAccount(
  name,
  { from, fix, setting, detail = '', registryPath, readFile, exists },
) {
  let raw;
  try {
    raw = readFile(registryPath);
  } catch (e) {
    throw new CodexAccountError(
      `${setting}=${name} needs the Codex account registry ${registryPath}, ` +
        `which could not be read (${e.code || e.message}); ${fix}`,
    );
  }
  let registry;
  try {
    registry = JSON.parse(raw);
  } catch (e) {
    throw new CodexAccountError(
      `the Codex account registry ${registryPath} is not valid JSON (${e.message}); ${fix}`,
    );
  }
  const accounts = registry?.accounts;
  if (!accounts || typeof accounts !== 'object' || Array.isArray(accounts)) {
    throw new CodexAccountError(
      `the Codex account registry ${registryPath} has no "accounts" map; ${fix}`,
    );
  }
  const known = Object.keys(accounts).sort();
  if (!Object.hasOwn(accounts, name)) {
    throw new CodexAccountError(
      `unknown Codex account "${name}" (${setting}, from ${from}); the registry ` +
        `${registryPath} knows: ${known.length ? known.join(', ') : '(none)'}`,
    );
  }
  const home = accounts[name];
  if (typeof home !== 'string' || home.trim() === '') {
    throw new CodexAccountError(
      `Codex account "${name}" in ${registryPath} has no folder path; known accounts: ${known.join(', ')}${detail}`,
    );
  }
  const authPath = join(home, 'auth.json');
  if (!exists(authPath)) {
    throw new CodexAccountError(
      `Codex account "${name}" (${home}) is not signed in: ${authPath} does not exist. Sign it ` +
        `in with that account's launcher, or pick another account (known: ${known.join(', ')})${detail}`,
    );
  }
  return { account: name, home };
}

/** Resolve the configured cloud login independently of the local account switch. */
export function resolveCodexCloudAccount({
  config,
  repoRoot = OWN_REPO_ROOT,
  registryPath = codexAccountRegistryPath(),
  readFile = (path) => readFileSync(path, 'utf8'),
  exists = existsSync,
} = {}) {
  const name = (config ?? loadCoordConfig(repoRoot)).codexCloudAccount;
  if (name == null) return null;
  const setting = 'codexCloudAccount';
  const from = 'coord.config.json';
  const fix = `fix ${from} ${setting} or the registry`;
  const { account, home } = lookupCodexAccount(name, {
    from,
    fix,
    setting,
    detail: `; ${fix}`,
    registryPath,
    readFile,
    exists,
  });
  return { account, home, source: 'cloud-config', args: [...CODEX_FILE_STORE_ARGS] };
}

/** The one start-of-run line naming the account a run's Codex calls use. */
export function describeCodexAccount(resolution) {
  if (!resolution || resolution.source === 'unset') return 'codex account: default';
  if (resolution.source === 'codex-home') {
    return (
      `codex account: CODEX_HOME=${resolution.home} (set in the environment, so it wins)` +
      (resolution.ignoredAccount
        ? `; ${CODEX_ACCOUNT_ENV_VAR}=${resolution.ignoredAccount} ignored`
        : '')
    );
  }
  return `codex account: ${resolution.account} (${resolution.home})`;
}

// plan 2665 — cloud self-bootstrap. A cloud sandbox starts with neither the codex
// CLI nor ~/.codex/auth.json; the full-egress envs carry the ChatGPT login as an
// env secret instead, under the name coord.config.json's `codexAuthEnvVar` names
// (recipe proven by the 2026-07-31 zed smoke,
// report branch claude/codex-cloud-smoke-report: npm install -g @openai/codex ~8s,
// decode secret → auth.json chmod 600). BOTH steps gate on the secret being
// present — a local machine never carries it, so this never installs
// or writes anything locally. The secret's value is never logged. Failures are
// non-fatal here: the run proceeds and the normal transport-failure exit (2)
// triggers the /claude-review fallback.
// plan 3380 — the MAIN checkout, which is what codex keys project/hook trust on
// (never the worktree: `~/.codex/config.toml` carries no worktree entries at all,
// codex resolves the project layer through the shared Git directory, so every
// `.claude/worktrees/<slug>` inherits the main checkout's trusted layer — see
// docs/coord/rule-tiers.md § The multi-runtime mirroring problem). Derived, never hardcoded to the
// sandbox's `/home/user/vetapp`, so the same seam is correct on a local checkout.
// Returns null on any git failure; every caller treats that as "seed nothing".
//
// The common-dir resolution itself is `resolveCommonDirPath` (scripts/coord/lock-path.mjs), not a
// local re-roll: that helper already scrubs every `GIT_*` env var before the child runs (a
// stray ambient `GIT_DIR` would otherwise resolve some OTHER checkout and we would trust the
// wrong project) and already normalizes the absolute-from-a-worktree vs. relative-`.git`-from-
// the-main-checkout shapes git returns on Windows. Both were bugs it was written to fix.
export function resolveCodexTrustRoot(anchor) {
  try {
    return dirname(resolveCommonDirPath({ anchor }));
  } catch {
    return null;
  }
}

// plan 3380 — cloud hook-trust seeding. A full-egress sandbox has NO
// `~/.codex/config.toml` at all (measured plan 3377, re-measured 3380), so it holds
// zero `[projects...]` trust entries — and an UNTRUSTED project never loads
// `.codex/hooks.json`, so every context-injection hook fires SILENTLY dark. Measured
// 3380: project trust is the gating layer, and `--dangerously-bypass-hook-trust`
// ALONE does not lift it (bypass acknowledged, still zero hooks fired); project trust
// alone fires zero hooks too. BOTH halves are required — this function writes the
// persisted half, codexHookTrustArgs() below passes the per-invocation half.
//
// Persisted, not `-c projects…` on the CLI: measured 3380 that a CLI override of the
// projects table does NOT establish trust (still zero hooks) — codex reads project
// trust from the config FILE only.
//
// Two hard safety gates, both deliberate:
//  - the configured codex-auth env var gates the whole thing, exactly like the auth write
//    above, so a LOCAL machine (which never carries the secret) is never touched. The operator's
//    real `~/.codex/config.toml` carries their genuine per-event `trusted_hash`
//    entries; clobbering it would take the LOCAL /gpt-review lane silently dark —
//    the precise hazard this whole line of work exists to prevent.
//  - Existing content is always carried over VERBATIM. A config.toml that already trusts this
//    project is left byte-identical; one that does not yet mention it gets our table added
//    after its existing bytes; one that mentions it WITHOUT trusting it is left alone and
//    logged (an explicit `trust_level = "untrusted"` is a decision, not a gap to overwrite).
//    Adding rather than skipping is what keeps the "already dark" case recoverable: an early
//    version skipped seeding entirely whenever any config.toml existed, which meant a sandbox
//    where anything had written one for any reason stayed silently uninjected forever — the
//    exact failure this whole plan closes (review 3380, five finders).
//
// `trustAnchor` is the checkout being REVIEWED (`--repo`), not `process.cwd()`. Trust must key
// on the main checkout of the repo whose hooks will fire; resolving from the launcher's cwd
// trusted whatever repo the operator happened to be standing in, which is a different project
// whenever `--repo` points elsewhere — the flag's entire purpose (review 3380, five finders).
// plan 3380 — is `root` already present in this config, and is it actually TRUSTED?
// Returns 'trusted' | 'present' | 'absent'.
//
// Line-anchored, not a substring scan: `current.includes('[projects."…"]')` also matched the
// table name inside a COMMENT (or any other prose), which would read as "already trusted" and
// skip seeding forever. And presence alone is not trust — a table carrying
// `trust_level = "untrusted"` is an explicit decision, so it is reported as 'present' and left
// alone rather than silently counted as good (review 3380 round 2, five finders).
//
// Both quote spellings are recognized: codex writes `[projects.'<path>']` (a TOML literal
// string), we write the basic-string form. Missing one would append a duplicate table for a
// path already present, and duplicate TOML tables are a parse error.
export function projectTrustState(configText, root, key = root) {
  const headers = [`[projects."${key}"]`, `[projects.'${root}']`];
  const lines = configText.split(/\r?\n/);
  // A header may carry a trailing inline comment (`[projects."/x"]  # note`). Since every
  // header string ends in `]`, anything following it can only be whitespace or a comment, so
  // "equals, or starts-with followed by space/tab/#" is exact without parsing TOML. Matching
  // the trimmed line alone missed those and reported 'absent' — which would append a SECOND
  // table for a path already present, and a duplicate TOML table is a parse error that bricks
  // the entire config rather than merely leaving it un-seeded (review 3380 round 3).
  const isHeader = (line) =>
    headers.some((h) => line === h || (line.startsWith(h) && /^[ \t#]/.test(line.slice(h.length))));
  for (let i = 0; i < lines.length; i++) {
    if (!isHeader(lines[i].trim())) continue;
    // Scan this table's body — up to the next table header — for a trusted trust_level.
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j].trim();
      if (line.startsWith('[')) break;
      if (/^trust_level\s*=\s*['"]trusted['"]\s*$/.test(line)) return 'trusted';
    }
    return 'present';
  }
  return 'absent';
}

export function ensureCodexProjectTrust({
  env = process.env,
  configPath = join(homedir(), '.codex', 'config.toml'),
  trustAnchor = process.cwd(),
  trustRoot,
  logFn = log,
  authEnvVar = DEFAULT_CODEX_AUTH_ENV_VAR,
} = {}) {
  if (!env[authEnvVar]) return { wroteTrust: false };
  const root = trustRoot === undefined ? resolveCodexTrustRoot(trustAnchor) : trustRoot;
  if (!root) {
    logFn('codex bootstrap: could not resolve the main checkout — hook trust not seeded');
    return { wroteTrust: false };
  }
  // A control character in the path cannot be represented in a TOML basic string, so writing
  // it would produce a config codex refuses to parse — which takes out every setting in the
  // file, not just ours. Refuse to seed instead.
  if (/[\u0000-\u001f\u007f]/.test(root)) {
    logFn('codex bootstrap: main checkout path has a control character — hook trust not seeded');
    return { wroteTrust: false };
  }
  // TOML basic-string escaping for the path key: backslash first, then quote.
  const key = root.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const table = `[projects."${key}"]`;
  const block =
    '# Added by scripts/gpt-review.mjs (plan 3380): a cloud sandbox starts with no\n' +
    '# ~/.codex/config.toml, and without a trusted project codex never loads .codex/hooks.json,\n' +
    '# so every context-injection hook fires SILENTLY dark. Never written on a local machine.\n' +
    `${table}\ntrust_level = "trusted"\n`;
  try {
    mkdirSync(dirname(configPath), { recursive: true });
    if (existsSync(configPath)) {
      const current = readFileSync(configPath, 'utf8');
      const state = projectTrustState(current, root, key);
      if (state === 'trusted') return { wroteTrust: false };
      if (state === 'present') {
        // The table exists but does not say trusted. Appending a second table for the same
        // path is a TOML duplicate-key parse error, and REWRITING someone's explicit
        // `trust_level = "untrusted"` would override a deliberate decision — so do neither,
        // and say why injection will be dark instead of failing silently.
        logFn(
          `codex bootstrap: ${configPath} already has a [projects] entry for ${root} that is ` +
            'not trust_level = "trusted" — leaving it alone; codex hooks stay untrusted',
        );
        return { wroteTrust: false };
      }
      // Read-concat-atomic-replace rather than appendFileSync: the whole file lands in one
      // rename, so a mid-write failure can never leave a half-appended table behind (which
      // would be unparseable TOML, taking out every setting in the file, not just ours).
      // Existing bytes are carried over verbatim. Cross-PROCESS races are out of scope by
      // construction — the bootstrap runs once per process, before any finder spawns.
      atomicWriteTextSync(configPath, `${current}${current.endsWith('\n') ? '' : '\n'}\n${block}`);
      logFn(`codex bootstrap: appended ~/.codex/config.toml project trust for ${root}`);
      return { wroteTrust: true };
    }
    // atomicWriteTextSync (scripts/coord/atomic-write.mjs) rather than another hand-rolled
    // temp-write/rename: it fsyncs and cleans up its temp on failure, so a mid-write error
    // cannot leave a torn config that the existsSync branch above would then treat as real.
    atomicWriteTextSync(configPath, block);
    logFn(`codex bootstrap: seeded ~/.codex/config.toml project trust for ${root}`);
    return { wroteTrust: true };
  } catch (e) {
    // Non-fatal, like every other bootstrap step: the run proceeds with injection dark
    // rather than failing the review outright.
    logFn(`codex bootstrap: hook-trust seeding failed (${e.message}) — continuing uninjected`);
    return { wroteTrust: false };
  }
}

// plan 3380 — the per-invocation half of the trust fix, cloud-lane only.
//
// `--dangerously-bypass-hook-trust`: codex trusts hooks by a per-event content hash it
// computes itself, recorded only by the interactive `/hooks` flow — there is no
// non-interactive command that grants hook trust (checked: `codex debug`, `codex doctor`,
// 0.149.0), so an unattended sandbox cannot earn one. Synthesizing the hash ourselves was
// rejected: the rule is not documented and not guessable (measured 3380 — sha256 of the
// command string and of the serialized handler object both fire zero hooks), it lives in a
// stripped Rust binary and can change on any codex release, it would fail SILENTLY DARK when
// it does, and a hash we compute from the very file it attests is self-signing that proves
// nothing an attacker who can edit that file could not equally forge. The bypass is the
// honest form of the same trust decision, and codex prints a warning on every use.
//
// The vetted-source argument the flag's own docs ask for: this sandbox is ephemeral,
// single-tenant, and clones exactly one repo from one known remote — and it ALREADY executes
// that repo's code by design (pnpm lifecycle scripts, the husky hooks, the test batteries,
// the land spine). Hook trust guards an interactive user against a repo they have not read;
// it is not a boundary in an automation sandbox whose entire purpose is running this repo.
//
// `approval_policy="never"`: trusting the project activates the repo's own
// `.codex/config.toml`, whose `approval_policy = "on-request"` would newly let an unattended
// finder BLOCK on an escalation prompt (an untrusted project ran at `approval: never`;
// measured 3380 that a trusted one reports `approval: on-request`). Pinning it back keeps
// this change scoped to context injection and nothing else.
//
// plan 3958 review (key 10k7z8u): `authEnvVar` used to default to the neutral literal
// DEFAULT_CODEX_AUTH_ENV_VAR ('CODEX_LOGIN_B64'), so a caller that omitted the override (as
// sol-run.mjs and geo-engines/chatgpt.mjs both do) silently read the WRONG env var whenever a
// project's coord.config.json sets its own `codexAuthEnvVar` name (a real project does — see
// that project's own coord.config.json, never spelled out here so this file stays free of any
// one project's naming). The default now comes from the loaded coord config for `repoRoot` (the checkout whose
// coord.config.json governs this run), so every caller is right without passing anything; the
// explicit `authEnvVar` param remains for callers/tests that need a different name than
// `repoRoot`'s own config resolves to.
export function codexHookTrustArgs(
  env = process.env,
  repoRoot = process.cwd(),
  authEnvVar = loadCoordConfig(repoRoot).codexAuthEnvVar,
) {
  return env[authEnvVar]
    ? ['--dangerously-bypass-hook-trust', '-c', 'approval_policy="never"']
    : [];
}

// ─── plan 9334 — plain HTTPS for every Codex call on a cloud box ─────────────
// `codex exec` opens a WebSocket by default. A cloud box's managed proxy lists WebSocket
// upgrades among the things it does not carry, and a socket that does open can still lose a
// long answer, so on a cloud session every call selects a provider with WebSockets off. Same
// subscription, same endpoint, same proxy: only the transport changes.
//
// Per call, never written to config.toml: `model_provider` is a ROOT key, and a home that
// already ends in a `[projects…]` table would swallow an appended one.
//
// The settings live in codex-https.json, which the Python transport (`codex_https_decision`) reads
// too. Both run the cases in codex-https-vectors.json; keep the two in step. Read on use, never at
// import: a tool that copies only this module's import closure has no such file, and must still run.
//
// An explicit provider choice always wins, and an unreadable configuration counts as one: a
// `-c` value beats every file, so adding ours would silently replace somebody's decision.
const CODEX_HTTPS_URL = new URL('./codex-https.json', import.meta.url);
// Root keys that choose a provider, a profile (which can carry a provider) or an endpoint.
const PROVIDER_CHOICE_KEYS = ['model_provider', 'profile', 'openai_base_url', 'chatgpt_base_url'];
const SYSTEM_CODEX_CONFIG = '/etc/codex/config.toml';
const TOML_ESCAPES = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\' };

/**
 * Every key path a TOML text sets, as arrays of key parts, table headers included. Throws a
 * SyntaxError on text it cannot follow. It reads keys, not values: strings, arrays and inline
 * tables are walked only so that a key-like word inside a value is never taken for a key.
 */
function tomlKeyPaths(text) {
  const s = String(text);
  const paths = [];
  let i = 0;
  const fail = (what) => {
    throw new SyntaxError(`${what} at line ${s.slice(0, i).split('\n').length}`);
  };
  const blanks = () => {
    while (s[i] === ' ' || s[i] === '\t') i++;
  };
  const comment = () => {
    if (s[i] === '#') while (i < s.length && s[i] !== '\n') i++;
  };
  const gap = () => {
    for (;;) {
      const from = i;
      while (/[ \t\r\n]/.test(s[i] ?? '')) i++;
      comment();
      if (i === from) return;
    }
  };
  const endOfLine = () => {
    blanks();
    comment();
    if (s[i] === '\r') i++;
    if (i < s.length && s[i] !== '\n') fail('unexpected text');
  };
  // TOML's basic-string escapes, and the line join of a multiline string. An escape TOML does not
  // have, or half a character, is an error, as in TOML.
  const unescaped = (inner) =>
    inner.replace(
      /\\(?:u([0-9A-Fa-f]{4})|U([0-9A-Fa-f]{8})|([ \t]*\r?\n\s*)|([\s\S]))/g,
      (_, short, long, join, one) => {
        if (join !== undefined) return '';
        if (one !== undefined) return TOML_ESCAPES[one] ?? fail('unknown escape');
        const code = parseInt(short ?? long, 16);
        if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) fail('unknown escape');
        return String.fromCodePoint(code);
      },
    );
  // One quoted string from its opening quote; the text of a single-line one.
  const quoted = () => {
    const q = s[i];
    const from = i++;
    while (i < s.length && s[i] !== q && s[i] !== '\n') i += q === '"' && s[i] === '\\' ? 2 : 1;
    if (s[i] !== q) fail('unclosed string');
    i++;
    const inner = s.slice(from + 1, i - 1);
    if (inner.includes('\n')) fail('unclosed string');
    return q === "'" ? inner : unescaped(inner);
  };
  const multiline = (run) => {
    const from = (i += 3);
    while (i < s.length && !s.startsWith(run, i)) i += run[0] === '"' && s[i] === '\\' ? 2 : 1;
    if (i >= s.length) fail('unclosed string');
    if (run[0] === '"') unescaped(s.slice(from, i));
    i += 3;
    // Up to two quotes before the closing three belong to the text.
    for (let extra = 0; extra < 2 && s[i] === run[0]; extra++) i++;
  };
  const key = () => {
    const parts = [];
    for (;;) {
      blanks();
      if (s[i] === '"' || s[i] === "'") parts.push(quoted());
      else {
        const from = i;
        while (/[A-Za-z0-9_-]/.test(s[i] ?? '')) i++;
        if (i === from) fail('expected a key');
        parts.push(s.slice(from, i));
      }
      blanks();
      if (s[i] !== '.') return parts;
      i++;
    }
  };
  // The items of an array or inline table, from its opening bracket.
  const items = (close, readItem) => {
    i++;
    for (gap(); s[i] !== close; gap()) {
      readItem();
      gap();
      if (s[i] === ',') i++;
      else if (s[i] !== close) fail(`expected "${close}"`);
    }
    i++;
  };
  const value = (path) => {
    if (s.startsWith('"""', i) || s.startsWith("'''", i)) multiline(s.slice(i, i + 3));
    else if (s[i] === '"' || s[i] === "'") quoted();
    else if (s[i] === '[') items(']', () => value(path));
    else if (s[i] === '{') items('}', () => pair(path));
    else {
      const from = i;
      while (/[A-Za-z0-9_+:.-]/.test(s[i] ?? '')) i++;
      if (i === from) fail('expected a value');
      // A date and a time may stand with one space between them.
      if (/^ \d\d:/.test(s.slice(i, i + 4))) for (i++; /[0-9:.+Zz-]/.test(s[i] ?? ''); ) i++;
    }
  };
  const pair = (base) => {
    const path = [...base, ...key()];
    if (s[i] !== '=') fail('expected "="');
    i++;
    blanks();
    paths.push(path);
    value(path);
  };
  let table = [];
  for (gap(); i < s.length; gap()) {
    if (s[i] === '[') {
      const close = s[i + 1] === '[' ? ']]' : ']';
      i += close.length;
      table = key();
      if (!s.startsWith(close, i)) fail('unclosed table header');
      i += close.length;
      paths.push(table);
    } else pair(table);
    endOfLine();
  }
  return paths;
}

// `providerId` is our own provider's: a definition of it would be merged with ours. `openai` is
// the default we replace.
function providerChoice(paths, providerId) {
  const hit = paths.find(
    (p) =>
      (p.length === 1 && PROVIDER_CHOICE_KEYS.includes(p[0])) ||
      (p[0] === 'model_providers' && [providerId, 'openai'].includes(p[1])),
  );
  return hit ? hit.slice(0, 2).join('.') : null;
}

// The provider choice already on a caller's command line, or null.
function callerChoice(args, providerId) {
  for (let n = 0; n < args.length; n++) {
    const arg = String(args[n]);
    if (/^(-p|--profile(=|$))/.test(arg)) return '--profile';
    if (/^--(oss$|local-provider(=|$))/.test(arg)) return arg.split('=')[0];
    let setting = null;
    if (arg === '-c' || arg === '--config') setting = String(args[++n] ?? '');
    else if (arg.startsWith('--config=')) setting = arg.slice('--config='.length);
    else if (/^-c./.test(arg)) setting = arg.slice(2);
    if (setting === null) continue;
    let choice;
    try {
      // The key alone: a bare word is a valid `-c` value and not valid TOML.
      const paths = tomlKeyPaths(`${setting.split('=')[0]}=0`);
      if (paths[0].join('.') === 'model_providers') return 'model_providers';
      choice = providerChoice(paths, providerId);
    } catch {
      return 'a -c key that could not be read';
    }
    if (choice) return choice;
  }
  return null;
}

// The config files Codex could layer for this call: the box's own, the selected home's, and the
// project ones from `cwd` upwards. Every parent is looked at, trusted or not: reading one file
// too many can only leave a call as it was before this plan.
function codexConfigFiles(home, cwd) {
  const files = [SYSTEM_CODEX_CONFIG, join(home, 'config.toml')];
  for (let dir = resolvePath(cwd); ; dir = dirname(dir)) {
    files.push(join(dir, '.codex', 'config.toml'));
    if (dirname(dir) === dir) return [...new Set(files)];
  }
}

// The names the login secret can have: the repo the call runs for, and this checkout.
function loginVariables(repoRoot) {
  return [
    ...new Set([repoRoot, OWN_REPO_ROOT].map((root) => loadCoordConfig(root).codexAuthEnvVar)),
  ];
}

/**
 * Whether one Codex call gets the HTTPS settings: `{ applied, args, reason }`. Reads the config
 * files and writes nothing. `home` is the Codex home the call runs under, `cwd` its folder and
 * `callerArgs` the Codex arguments its caller chose.
 */
function codexHttpsDecision({
  env = process.env,
  repoRoot = process.cwd(),
  cwd = repoRoot,
  home = codexHomeFor(null),
  callerArgs = [],
  authEnvVars,
  readFile = (path) => readFileSync(path, 'utf8'),
  settingsPath = CODEX_HTTPS_URL,
} = {}) {
  const no = (reason) => ({ applied: false, args: [], reason });
  if (!isCloudSession(env)) return no('not a cloud session');
  let names = authEnvVars;
  try {
    names ??= loginVariables(repoRoot);
  } catch (e) {
    return no(`the login variable's name could not be read (${e.message})`);
  }
  if (!names.some((name) => env[name])) return no(`${names.join(' or ')} is not set`);
  let shared;
  try {
    shared = JSON.parse(readFileSync(settingsPath, 'utf8'));
  } catch (e) {
    return no(`the shared settings could not be read (${e.code ?? e.message})`);
  }
  const asked = callerChoice(callerArgs, shared.providerId);
  if (asked) return no(`the caller sets ${asked}`);
  if (env.OPENAI_BASE_URL) return no('the environment sets OPENAI_BASE_URL');
  for (const path of codexConfigFiles(home, cwd)) {
    let choice;
    try {
      choice = providerChoice(tomlKeyPaths(readFile(path)), shared.providerId);
    } catch (e) {
      if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') continue;
      return no(`${path} could not be read (${e?.code ?? e?.message})`);
    }
    if (choice) return no(`${path} sets ${choice}`);
  }
  return {
    applied: true,
    args: shared.settings.flatMap((setting) => ['-c', setting]),
    reason: 'cloud session with the login secret',
  };
}

const httpsLinesPrinted = new Set();
// Once per process and line: a review makes a hundred calls that all decide alike.
function printHttpsLine(line) {
  if (httpsLinesPrinted.has(line)) return;
  httpsLinesPrinted.add(line);
  process.stderr.write(`${line}\n`);
}

/** The extra Codex arguments of one call (none when HTTPS is not chosen), and one stderr line
 *  saying which and why. Options: `codexHttpsDecision`. */
export function codexHttpsArgs({ printFn = printHttpsLine, ...options } = {}) {
  const { applied, args, reason } = codexHttpsDecision(options);
  printFn(`codex https: ${applied ? 'on' : 'off'} (${reason})`);
  return args;
}

function npmGlobalBinOnPath(globalBin, env, platform) {
  const path = platform === 'win32' ? win32 : posix;
  const normalize = (entry) => {
    const normalized = path.normalize(entry.trim().replace(/^"(.*)"$/, '$1'));
    const root = path.parse(normalized).root;
    const trimmed =
      root + normalized.slice(root.length).replace(platform === 'win32' ? /\\+$/ : /\/+$/, '');
    return platform === 'win32' ? trimmed.toLowerCase() : trimmed;
  };
  const pathKey =
    platform === 'win32' ? Object.keys(env).find((key) => key.toLowerCase() === 'path') : 'PATH';
  return (env[pathKey] ?? '')
    .split(path.delimiter)
    .some((entry) => entry !== '' && normalize(entry) === normalize(globalBin));
}

// The install call's time limit, shared by the plain install and the one repair (plan 6578 adds no new number).
const CODEX_INSTALL_TIMEOUT_MS = 300_000;
// The text the codex wrapper prints when npm skipped its optional platform package (plan 6296, 2026-11-18).
const MISSING_PLATFORM_PACKAGE_RX = /Missing optional dependency (@openai\/codex-[\w.-]+)/;
// A probe may return a plain boolean (injected seams) or `{ ok, text }` (the default probe).
const readProbe = (r) =>
  r !== null && typeof r === 'object'
    ? { ok: !!r.ok, text: String(r.text ?? '') }
    : { ok: !!r, text: '' };

export function ensureCodexBootstrap({
  env = process.env,
  platform = process.platform,
  // plan 5588: undefined = `<target home>/auth.json` (see below); a test may pin it.
  authPath,
  installFn,
  // plan 6578: a plain pass/fail boolean still works; the default probe returns `{ ok, text }` so the
  // bootstrap can name a missing platform package.
  repairFn,
  probeFn = codexAvailable,
  prefixFn = () =>
    execFileSync(platform === 'win32' ? 'npm.cmd' : 'npm', ['prefix', '-g'], {
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: 30_000,
      shell: platform === 'win32',
    }).trim(),
  logFn = log,
  trustFn = ensureCodexProjectTrust,
  // The checkout being REVIEWED (`--repo`), which is what the trust key must derive from —
  // not the launcher's cwd. Defaults to cwd only for callers that have no repo of their own.
  trustAnchor = process.cwd(),
  // Ambient-clock rule (vetapp CLAUDE.md): the instant is a PARAMETER, never a bare `Date.now()`
  // read inline where a test's expectation would have to race the real clock. Defaults to the
  // real clock for every production caller.
  now = Date.now(),
  // Same DI pattern as installFn/probeFn/trustFn above, defaulting to the real fs call. This is
  // ALSO the one seam a test has for driving the G3 race deterministically: the directory-create
  // is the only real side effect between the initial validation and the pre-rename recheck, so a
  // test's `mkdirFn` can create the dir for real AND then write a fresh valid login to `authPath`
  // to simulate "codex refreshed it in place while we were mid-repair" — no sleep, no thread.
  mkdirFn = mkdirSync,
  // plan 3958 review (key 10k7z8u): default from the loaded coord config for `trustAnchor` (the
  // checkout under review), not a neutral literal — see codexHookTrustArgs's own comment above
  // for the full rationale. `trustAnchor` is bound earlier in this same destructuring, so its
  // default (or an override) is already resolved by the time this expression runs.
  authEnvVar = loadCoordConfig(trustAnchor).codexAuthEnvVar,
  // plan 5588: which Codex account this process's spawns will use: the SAME resolution runCodex
  // makes (process env, then the configured switch file), not the `env` the secret is read from.
  accountFn = () => resolveCodexAccount(),
} = {}) {
  const b64 = env[authEnvVar];
  if (!b64) return { wroteAuth: false, installed: false, wroteTrust: false };

  // plan 5588: the bootstrap targets the Codex home the caller's spawns will actually use — an
  // explicit CODEX_HOME, else the selected account's home, else the default ~/.codex — and every
  // path below (auth.json, config.toml) derives from that ONE home. The secret is the DEFAULT
  // home's login (one login per cloud box), so it is seeded ONLY when the target is the default
  // home; a selected account or a different explicit CODEX_HOME keeps its own login as it is
  // (writing the default login there would make its calls bill the wrong account). Project trust
  // is set up in the target home in every case, so a selected account still gets hook trust. An
  // unusable switch means no target can be named: the bootstrap is skipped and the caller's own
  // resolution reports it.
  let resolution;
  try {
    resolution = accountFn();
  } catch (e) {
    if (!(e instanceof CodexAccountError)) throw e;
    logFn(`codex bootstrap: skipped — the Codex account switch is unusable (${e.message})`);
    return { wroteAuth: false, installed: false, wroteTrust: false, skipped: 'account-error' };
  }
  const defaultHome = join(homedir(), '.codex');
  const codexHome = codexHomeFor(resolution);
  const seedAuth = sameDirectory(codexHome, defaultHome);
  // An alias of the default home (a `~` form, a link) writes through the canonical path.
  const targetHome = seedAuth ? defaultHome : codexHome;
  if (authPath === undefined) authPath = join(targetHome, 'auth.json');
  const configPath = join(targetHome, 'config.toml');
  if (!seedAuth) {
    logFn(
      `codex bootstrap: ${describeCodexAccount(resolution)} is not the default home, so ` +
        `${authEnvVar} is not written there (that home keeps its own login); trust is still set up`,
    );
  }

  // plan 4019: validate BEFORE the write, so a garbage auth secret is refused with a named
  // reason here rather than a bare 401 three minutes later (`Buffer.from(b64, 'base64')`
  // essentially never throws, so garbage decodes "successfully" without this check). fix round
  // 2, H1 (findings 7a1326/468217/d7fb7b — three angles, one root cause): round 1 checked the
  // env value's SHAPE only, while `validateExistingAuth` below checks shape PLUS expiry — so an
  // expired-but-well-formed auth secret failed to REPLACE an expired existing file (shape
  // alone made `initialCheck.valid` for the OLD file `false`, fine) but then passed `envCheck.ok`
  // and got WRITTEN — the exact "looks fine, 401s three minutes later" outcome plan 4019 exists
  // to prevent, arrived at by a longer road. `now` is passed through so the env check applies the
  // SAME expiry rule (and the same `exp: null`-is-unknown semantics) `validateExistingAuth` does
  // — one shared helper (`authPayloadReason`, codex-auth-check.mjs), never two copies that drift.
  const envCheck = decodeAuthB64(b64, now);

  // An EXISTING file is no longer trusted blindly — the old `if (!existsSync(authPath))` gate
  // meant a sandbox whose auth.json was already truncated or torn (by anything else) skipped
  // repair forever, because the gate that would have fired never sees a file that already
  // exists. Validate whatever is there: same shape check as the env value, PLUS expiry (fix
  // round 1, G2) — shape alone let an EXPIRED but well-formed token pass as "valid" and be kept,
  // reproducing the original bug one level up (the file looks fine and codex 401s three minutes
  // later). `exp: null` (an opaque, non-JWT token) is UNKNOWN, not expired, per
  // `accessTokenExpiry`'s own contract — unknown stays unknown and is not treated as a failure.
  // Factored into a closure (rather than inlined once) because G3 below needs the exact same
  // check re-run immediately before the replacement, and a second hand-rolled copy is the exact
  // way the two would drift apart.
  function validateExistingAuth() {
    if (!existsSync(authPath)) return { valid: null, reason: null };
    let reason;
    try {
      reason = authPayloadReason(JSON.parse(readFileSync(authPath, 'utf8')), now);
    } catch (e) {
      reason = `not valid JSON (${e.message})`;
    }
    return { valid: reason == null, reason };
  }

  const initialCheck = seedAuth ? validateExistingAuth() : { valid: true, reason: null };
  const existingValid = initialCheck.valid === true;
  if (initialCheck.valid === false) {
    logFn(
      `codex bootstrap: existing ~/.codex/auth.json failed validation (${initialCheck.reason})`,
    );
  }

  let wroteAuth = false;
  if (!existingValid) {
    // Replace ONLY when the existing file is invalid AND the env value is valid — replacing an
    // existing file unconditionally would overwrite a sandbox whose codex CLI has already
    // REFRESHED the file in place with the OLDER env copy, which is the rotation bug in reverse
    // (see the module header). A valid existing file is left alone below regardless of what the
    // env carries — the one case that was already fine (`existingValid` true) never reaches here.
    if (envCheck.ok) {
      try {
        mkdirFn(dirname(authPath), { recursive: true });
        // fix round 1, G3: re-validate the target IMMEDIATELY before the rename. Between the
        // check above and here, another process (the codex CLI itself refreshes this file in
        // place on token rotation) can have written a good login, which an unconditional
        // replace would then clobber with the older env copy. This narrows the race window, it
        // does not close it — closing it fully would need a lock this path does not justify:
        // the rename below is already atomic, so the residual worst case is one redundant
        // overwrite by an equally-valid credential, never a torn file.
        const recheck = validateExistingAuth();
        if (recheck.valid === true) {
          logFn(
            'codex bootstrap: ~/.codex/auth.json became valid since the check above ' +
              '(a concurrent refresh) — skipping the replacement to avoid clobbering it',
          );
        } else {
          // Write-then-rename so a concurrent session (or a kill mid-write) can never
          // observe a truncated auth.json — the existsSync gate above would then skip
          // repair forever (review 2665 findings 4fd69c/42c0c8). rename is atomic on
          // the same filesystem on both POSIX and NTFS.
          const tmpPath = `${authPath}.tmp-${process.pid}`;
          writeFileSync(tmpPath, Buffer.from(b64, 'base64'), { mode: 0o600 });
          renameSync(tmpPath, authPath);
          wroteAuth = true;
          logFn(
            `codex bootstrap: wrote ~/.codex/auth.json from the configured auth secret (${authEnvVar})`,
          );
        }
      } catch (e) {
        logFn(`codex bootstrap: auth decode failed (${e.message}) — continuing, codex may 401`);
      }
    } else {
      logFn(
        `codex bootstrap: ${authEnvVar} failed validation (${envCheck.reason}) — ` +
          `neither the existing auth.json nor the env value is usable; continuing, codex may 401`,
      );
    }
  }
  let installed = false;
  let probed = readProbe(probeFn());
  let runnable = probed.ok;
  if (!runnable) {
    const npmBin = platform === 'win32' ? 'npm.cmd' : 'npm';
    // A hung registry/DNS/lock must not hang the whole runner past the
    // documented exit-2 → /claude-review fallback (findings 8c86b1/b30c10).
    const npmInstall = (args) =>
      execFileSync(npmBin, args, {
        timeout: CODEX_INSTALL_TIMEOUT_MS,
        stdio: 'pipe',
        shell: platform === 'win32',
      });
    const install = installFn ?? (() => npmInstall(['install', '-g', '@openai/codex']));
    try {
      install();
      installed = true;
      probed = readProbe(probeFn());
      runnable = probed.ok;
      if (!runnable && MISSING_PLATFORM_PACKAGE_RX.test(probed.text)) {
        // plan 6578: a box whose install skipped the optional platform package (plan 6296, 2026-11-18).
        // Reproduced 2026-11-23: `npm install --omit=optional` gives the same error and
        // `npm install --include=optional` repairs it. One repair, no pin, the install's own time limit.
        // One repair, not more: in that 2026-11-23 reproduction the first --include=optional install repaired it (plan 6578 E5).
        const missing = MISSING_PLATFORM_PACKAGE_RX.exec(probed.text)[1].replace(/\.$/, '');
        logFn(
          `codex bootstrap: ${missing} (the platform package) is missing from the install; running one repair install with --include=optional`,
        );
        try {
          (
            repairFn ?? (() => npmInstall(['install', '-g', '@openai/codex', '--include=optional']))
          )();
          probed = readProbe(probeFn());
          runnable = probed.ok;
          if (runnable) logFn('codex bootstrap: the repair install made "codex" runnable');
        } catch (e) {
          logFn(`codex bootstrap: the repair install failed (${e.message})`);
        }
      }
      if (runnable) {
        logFn('codex bootstrap: installed @openai/codex globally');
      } else {
        let prefix = 'unknown';
        try {
          prefix = String(prefixFn() ?? '').trim() || 'unknown';
        } catch {}
        if (prefix === 'unknown') {
          logFn(
            'codex bootstrap: installed @openai/codex but "codex" is still not runnable; npm prefix -g could not be read, so the PATH check was skipped',
          );
        } else {
          const globalBin = platform === 'win32' ? prefix : `${prefix}/bin`;
          const pathDiagnostic = npmGlobalBinOnPath(globalBin, env, platform)
            ? 'IS on PATH, so the install or the binary itself is broken'
            : 'is not on PATH';
          logFn(
            `codex bootstrap: installed @openai/codex but "codex" is still not runnable; npm global bin is ${globalBin} (npm prefix -g = ${prefix}), which ${pathDiagnostic}`,
          );
        }
      }
    } catch (e) {
      logFn(`codex bootstrap: npm install -g @openai/codex failed (${e.message})`);
    }
  }
  // plan 3380: seed project trust LAST — it is the only step that is useless without a
  // working codex, and keeping it after the install means a bootstrap that fails to install
  // still leaves no stray config behind.
  const { wroteTrust } = trustFn({ env, logFn, trustAnchor, authEnvVar, configPath });
  return { wroteAuth, installed, wroteTrust, runnable, codexHome, seededAuth: seedAuth };
}

// resolveCodexBin() answers "which binary name to spawn", not "is it runnable" —
// on non-win32 it unconditionally returns 'codex'. This probes actual runnability
// (the signal the bootstrap's install step needs in a fresh cloud sandbox).
// shell:true on win32: Node refuses to execFile a .cmd shim directly (EINVAL),
// which misread an installed CLI as absent (finding 022e16). timeout: a wedged
// first-run wrapper must not hang the bootstrap (finding db3cca).
function codexAvailable() {
  const bin = resolveCodexBin();
  if (!bin) return { ok: false, text: '' };
  try {
    const out = execFileSync(bin, ['--version'], {
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: 30_000,
      shell: process.platform === 'win32',
    });
    // plan 6578: a wrapper that prints the missing-package text and still exits 0 is not runnable.
    return { ok: !MISSING_PLATFORM_PACKAGE_RX.test(String(out)), text: String(out) };
  } catch (e) {
    return { ok: false, text: `${e?.stderr ?? ''}\n${e?.stdout ?? ''}\n${e?.message ?? ''}` };
  }
}

// plan 3637 — render an exit code for a human, keeping the SIGNAL case honest.
// `waitForExit` reports a signal death as `code: null` (Node emits close with a null
// code and the signal name, which waitForExit does not carry), so a bare `${code}`
// would read "null" — the one shape a reader is most likely to misfile as a missing
// value rather than as a killed process.
//
// The phrasing is a dash rather than parentheses so it reads correctly in ALL THREE
// slots that use it, the third of which is already parenthesised:
//   `codex exit null — killed by signal`
//   `exit null — killed by signal`
//   `no output file (rc=null — killed by signal)`
//
// Review round 1 (findings 845458 / 79c886 / ebd813 / 7a9483 et al., 8 angles on the
// same root cause): "code === null" alone does NOT mean a signal death. waitForExit
// resolves `{ code: null, error }` for an ASYNC SPAWN failure too (kill-tree.mjs's own
// doc comment says so), and the liveness probe's kill (plan 3966, replacing the old
// fixed-timeout kill) sends the child into a null code as well. Both are disambiguated
// at the ONE call site that could confuse them — the log line below is guarded on
// `!error && !dead` — rather than by widening this renderer, which has no access to
// either fact. Exported for the test that pins it.
export function describeExit(code) {
  return code === null || code === undefined ? 'null — killed by signal' : String(code);
}

// ─── plan 3966 — the liveness probe that replaced the fixed wall-clock kill ──
// See the file header for the ruling and the evidence table this is built on.
// `LIVENESS_START_AFTER_S`/`LIVENESS_WINDOW_S` are exported so a test and a
// reader can both cite them rather than re-typing the numbers.
export const LIVENESS_START_AFTER_S = 1800; // 30 minutes — the ruling's "generous period"
// windowS: 600 (ten minutes of silence after the half-hour mark) is a SPEC-PASS
// default, not an operator ruling — chosen against T0's measured worst-case
// healthy gap of 83 s (stdout+stderr, one real 301 s finder call), 7.2x headroom.
export const LIVENESS_WINDOW_S = 600;

// The probe's clock is MONOTONIC, never `Date.now()` (review round 1, findings
// 6071d1 / 3861b7). Every number this probe compares is a DURATION, and
// `Date.now()` is wall-clock: an NTP correction, a DST shift or a manual clock
// set jumps it, and a forward jump alone can satisfy both thresholds and kill a
// perfectly healthy call, while a backward jump postpones killing a genuinely
// dead one. `process.hrtime.bigint()` cannot jump. Injectable so the tests can
// drive the condition at exact fake instants instead of sleeping.
function defaultMonotonicNowMs() {
  return Number(process.hrtime.bigint() / 1_000_000n);
}

// armLivenessProbe({ child, startAfterS, windowS, tickMs, onDead, nowMs })
//   -> { bump(), disarm(), tick() }
//
// Shared by runCodex and runClaudeArm (one helper, not two copies). `bump()` is
// called from each function's existing stdout/stderr `data` listeners — the ones
// that already accumulate the call's output — so only real child output counts
// as progress; the runner's own polling never bumps it. A repeating tick (every
// `tickMs`, derived from `windowS` when not given so a seconds-scale test still
// has resolution) kills the process tree the instant BOTH hold: the call has run
// at least `startAfterS + windowS` in total, AND no progress has been seen for a
// full `windowS`. That conjunction is what makes a slow-but-progressing call
// immune at any wall time, a call that goes silent after the start mark die
// after exactly one window from its last output, and a call that goes silent
// before the start mark survive until the mark plus one window — never earlier.
// `disarm()` clears the timer (called wherever the old `clearTimeout(timer)` ran,
// right after `waitForExit`); the timer is `unref()`'d so a finished child never
// keeps the runner process alive on its own.
//
// `tick()` runs ONE evaluation and is what the interval calls. It is returned so
// a test can drive the predicate deterministically against an injected `nowMs`
// rather than asserting on real elapsed time — the flake class that made three
// of this round's findings (6d074e / b766cb / c9f6f7) and that the repo has
// measured before on this very battery (CLAUDE.md § Conventions).
//
// `onDead({ childAlreadyExited })` reports whether the child had ALREADY exited
// when the condition fired, so the caller can withhold the `dead` LABEL from a
// child that exited on its own — its own exit code is the truthful outcome, not
// "dead". The tick deliberately does NOT bail out on an exited child (an earlier
// draft of this probe did), because bailing means never disarming and never
// reporting anything at all.
//
// What this probe CANNOT do, stated plainly so the next reader does not assume
// otherwise (review rounds 1-2, findings 4a1f17 then a42a1d / af37e0 / d1c4fc /
// cbb84e / ae23a2 / 2ae76b / 5fe9e8 — seven angles on one root cause, and the
// correction of round 1's own reasoning): when the direct child has already
// exited while a GRANDCHILD inherits its stdout/stderr and holds them open,
// nothing here can release that tree. `waitForExit` resolves on 'close', not
// 'exit', so it stays pending; and `killProcessTree(child)` is a documented
// no-op on an exited root (`kill-tree.mjs:375`) — a guard `force: true`
// deliberately does not relax, because a pid the OS may have recycled must
// never be signalled. Once the direct child is gone its descendants have been
// re-parented away, so its pid no longer reaches them by any tree walk either.
//
// That exposure is PRE-EXISTING and unchanged by this plan: the fixed 900s
// timeout this probe replaced called the very same `killProcessTree(child)` and
// no-opped identically in exactly this case. Round 1 of this plan's review
// asserted the opposite ("a hang the old fixed timeout did not have") and that
// claim was wrong. Fixing it for real means changing the `waitForExit` /
// `killProcessTree` contract in `kill-tree.mjs`, a seam the land spine shares
// with `run-land-tests` and `queued-run` — out of this plan's file surface and a
// different risk class — so it is recorded in `docs/handoff/infra-debt.md`
// rather than fixed here: the entry is
// `codex-child-that-exits-while-a-grandchild-holds-its-stdio-hangs-gpt-review-forever`,
// filed on master at `19634957a3` (round 3 finding 1eaa68 correctly noted that
// this pointer named no findable entry while the line sat on master and not yet
// in this branch's own tree — hence the sha and the slug, so it is checkable
// either way). The kill call below is kept as honest best effort: it releases a
// still-running child, and is a harmless no-op otherwise.
export function armLivenessProbe({
  child,
  startAfterS = LIVENESS_START_AFTER_S,
  windowS = LIVENESS_WINDOW_S,
  tickMs = Math.min(30_000, Math.max(100, Math.round((windowS * 1000) / 10))),
  onDead,
  nowMs = defaultMonotonicNowMs,
}) {
  const start = nowMs();
  let lastProgressAt = start;
  let fired = false;
  const tick = () => {
    if (fired) return;
    const now = nowMs();
    if (now - start >= (startAfterS + windowS) * 1000 && now - lastProgressAt >= windowS * 1000) {
      fired = true;
      clearInterval(timer);
      onDead({
        childAlreadyExited: Boolean(
          child && (child.exitCode !== null || child.signalCode !== null),
        ),
      });
    }
  };
  const timer = setInterval(tick, tickMs);
  if (typeof timer.unref === 'function') timer.unref();
  return {
    bump() {
      lastProgressAt = nowMs();
    },
    disarm() {
      fired = true;
      clearInterval(timer);
    },
    tick,
  };
}

// plan 4019 fix round 1, G1: the ONE place `runCodex` folds a codex failure's transcript into a
// named class — called from BOTH non-zero-exit return sites below, so a third one can never drift
// away from the classifier the way the first attempt did (five review angles, keys fa2c93/5c2bd1/
// 2bcec7/556147/c9f9eb, all found the same root cause: the classifier was wired only into the
// `code !== 0` branch reached AFTER the no-output-file branch already returned, and the no-output
// shape is the PRIMARY one — measured, every rc=1 401/usage-limit failure in the 3982 incident
// produced no output file at all). `code` alone never discriminates: codex returns rc=1 for auth,
// quota and bad-args alike, so both captured streams are the classifier's input. Only the two
// classes that are genuinely actionable (`usage-limit`/`token-rotten`) are folded into a suffix —
// the generic `transport` class returns an empty suffix so the existing exact-match `error: "exit
// N"` / `"no output file (rc=N)"` strings (and every caller/test pinned to them) are untouched.
function classifyCodexFailure(stderr, stdout, code) {
  const cls = codexFailureClass(`${stderr}\n${stdout}`, code);
  const suffix =
    cls.class === 'usage-limit'
      ? ` [usage-limit${cls.reportedResetAt ? `, reported reset ${cls.reportedResetAt}` : ''}]`
      : cls.class === 'token-rotten'
        ? ' [token-rotten]'
        : '';
  return { failureClass: cls.class, failureClassReportedResetAt: cls.reportedResetAt, suffix };
}

// plan 6591: the child environment for a call that carries `wiki`. `env` undefined means the
// child inherits the process environment, so the result starts from it.
function withWikiEnv(env, { run, push }) {
  const out = { ...(env ?? process.env) };
  if (run) out.WIKI_RUN = String(run);
  else delete out.WIKI_RUN;
  if (push === false) out.WIKI_PUSH = 'off';
  else delete out.WIKI_PUSH;
  return out;
}

// One codex call: spawn, feed the prompt on stdin, watch it via a liveness
// probe (armLivenessProbe, above — no fixed wall-clock kill since plan 3966),
// parse tokens-used, read the --output-schema JSON. Returns { data, tokens,
// wallS } on success or { error, tokens?, wallS, tail? }.
// Exported since plan 3279 — the copy-review lane needs the identical transport
// (same argv, same read-only sandbox, same liveness probe, same "never throws"
// contract); copying ~70 lines of process handling into a sibling is exactly the
// fork the "reuse, don't fork" instruction rules out.
export async function runCodex({
  codexBin,
  model,
  prompt,
  schemaPath,
  outFile,
  cwd,
  // Passing a falsy `liveness` disables the probe entirely — the seam the
  // fake-codex test harness uses. Defaults to the two exported constants.
  liveness = { startAfterS: LIVENESS_START_AFTER_S, windowS: LIVENESS_WINDOW_S },
  // plan 5588: a resolveCodexAccount() result. Omitted, it is resolved here on every call (the
  // process environment, then the configured env file), so a flipped switch reaches the next call.
  // A resolution failure is returned as an error, never thrown (this function never throws).
  codexAccount,
  // plan 6591: { run, push } for the wiki loaders the child's hooks run. `run` labels the send
  // records (WIKI_RUN); `push: false` switches the text loaders off (WIKI_PUSH=off) and `push: true`
  // removes an inherited WIKI_PUSH so a kept seat is never switched off by its parent. Omitted, the
  // child's environment is account.env exactly. This function never reads an angle name.
  wiki,
}) {
  const t0 = Date.now();
  let account = codexAccount;
  if (account === undefined) {
    try {
      account = resolveCodexAccount();
    } catch (e) {
      return { error: `codex account: ${e.message}`, wallS: 0 };
    }
  }
  const args = [
    'exec',
    ...account.args,
    ...codexHttpsArgs({ repoRoot: cwd, home: codexHomeFor(account) }),
    '-m',
    model,
    '-s',
    'read-only',
    '-c',
    `model_reasoning_effort="${EFFORT}"`,
    // plan 3380: cloud-only, and a no-op array on a local machine (see codexHookTrustArgs).
    // Without these the finders run with hook-driven context injection SILENTLY dark — which
    // is how the cloud lane had been reviewing since plan 2665. `cwd` (the repo under review)
    // is passed through so codexHookTrustArgs' own default resolves the configured codex-auth
    // env var name for THIS repo (plan 3958 review, key 10k7z8u) rather than a neutral literal.
    ...codexHookTrustArgs(process.env, cwd),
    '--output-schema',
    schemaPath,
    '-o',
    outFile,
    '-',
  ];
  // Delete any output file a PREVIOUS call left at this path before spawning. Tags are stable
  // across runs, so on a resume the raw file from an earlier attempt is still sitting there — and
  // a call that exits non-zero without timing out then passes the existsSync check below and gets
  // its predecessor's JSON parsed and checkpointed as this call's success. The failure is silent
  // and looks exactly like coverage.
  //
  // A FAILED unlink is fatal, not best-effort. Swallowing it (the first version of this guard did)
  // leaves the exact hole the guard exists to close, only now behind a comment claiming it is
  // closed — and a locked or permission-denied file is precisely when a subsequent call is most
  // likely to fail without replacing it. `recursive` covers the pathological case of a DIRECTORY
  // sitting at the output path, which a plain unlink would refuse forever.
  // NOT `recursive`: this path is a FILE by construction, and a recursive force-delete pointed at
  // a generated path is a tree-deleting primitive nobody asked for. If a directory somehow sits
  // here, the unlink fails and the call errors out — which is exactly the outcome wanted.
  try {
    rmSync(outFile, { force: true });
  } catch (e) {
    return { error: `stale output not removable: ${e.message}`, wallS: 0 };
  }
  if (existsSync(outFile)) return { error: 'stale output still present after removal', wallS: 0 };
  let child;
  try {
    child = spawnWithTreeKill(codexBin, args, {
      cwd,
      env: wiki ? withWikiEnv(account.env, wiki) : account.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (e) {
    return { error: `spawn: ${e.message}`, wallS: 0 };
  }
  // plan 3369, task 1: stdout and stderr are now captured SEPARATELY (they used to be merged
  // into one `stdout` buffer) so a failed finder's stderr can be persisted verbatim rather than
  // interleaved with whatever codex wrote to stdout — the root cause the debt entries name
  // (docs/handoff/infra-debt.md gpt-review-9-of-11-codex-finders-fail-no-output-file and its two
  // corroborating sightings: "stderr of the codex exec child is not persisted on failure").
  // `tokens` is still parsed from the COMBINED text, matching the pre-3369 behaviour exactly —
  // codex's own "tokens used" trailer has been observed on either stream and this file has never
  // had to distinguish which.
  //
  // plan 3369 fix round 1 (0d4d1b): every error return below now carries BOTH streams in
  // full — `stderr` AND `stdout` (previously only a 500-char `tail` of stdout, and only on the
  // "no output file" branch). "Separately captured" (task 1's own fix) is not the same claim as
  // "the actionable explanation always lands on stderr" — a real failure was observed writing
  // its diagnosis to stdout while stderr carried only a generic "exit 1", so callFinderAngle
  // (below) must have BOTH to build a complete diagnostic, never pick one stream and drop the
  // other.
  let stdout = '';
  let stderr = '';
  let dead = false;
  const probe = liveness
    ? armLivenessProbe({
        child,
        startAfterS: liveness.startAfterS,
        windowS: liveness.windowS,
        tickMs: liveness.tickMs,
        // Best-effort kill: it releases a still-running child, and is a
        // documented no-op on one that already exited (see armLivenessProbe's
        // "what this probe CANNOT do" note — that descendant-held-stdio hang is
        // pre-existing and tracked in infra-debt, not fixed here). The `dead`
        // LABEL is the part that matters: an already-exited child reports its
        // own exit code, never 'dead'.
        onDead: ({ childAlreadyExited }) => {
          if (!childAlreadyExited) dead = true;
          killProcessTree(child);
        },
      })
    : null;
  child.stdout?.on('data', (d) => {
    stdout += d;
    probe?.bump();
  });
  child.stderr?.on('data', (d) => {
    stderr += d;
    probe?.bump();
  });
  // stdin errors arrive as an async 'error' EVENT (EPIPE when the process died
  // instantly) — without a listener Node escalates it to an uncaught exception
  // that kills the whole run; waitForExit below reports the process failure.
  child.stdin?.on('error', () => {});
  try {
    child.stdin.write(prompt);
    child.stdin.end();
  } catch {
    /* synchronous throw when stdin is already destroyed — waitForExit below reports it */
  }
  const { code, error } = await waitForExit(child);
  probe?.disarm();
  const wallS = Math.round((Date.now() - t0) / 1000);
  // plan 3637, the instrumentation half: `code` now rides EVERY return (it used to be
  // readable only from the interpolated "no output file (rc=…)" string, and not at all
  // on any other path), and a non-zero exit gets one log line wherever it happens. Both
  // exist so the rule chosen below can be re-judged later against what codex actually
  // returned in production, rather than re-derived from a code reading.
  //
  // The guard is `!error && !dead`, not a bare `code !== 0` (review round 1, findings
  // 845458 / ac65a4 / 45ab22 / 4c4b58 / 883e81 / 79c886 / ebd813 / 7a9483 — eight angles on
  // one root cause). waitForExit returns `code: null` for THREE different things: a signal
  // death, an async spawn failure (ENOENT/EACCES on codexBin — kill-tree.mjs documents this
  // explicitly), and the liveness probe's own kill (plan 3966, replacing the old fixed-timeout
  // kill this guard originally excluded). Logging on `code !== 0` alone fired before the
  // `if (error)` and `if (dead)` branches below, so a missing binary announced itself as
  // `codex exit null — killed by signal` and sent the reader off after an OOM killer.
  // Excluding both leaves exactly the case this line is for — the child ran, and exited
  // badly on its own — and costs no coverage: those two paths return `spawn: …` and
  // `dead`, which say more than this line ever could, and `code` still rides both returns.
  if (!error && !dead && code !== 0) log(`codex exit ${describeExit(code)}`);
  if (error)
    return {
      error: `spawn: ${error.message}`,
      code,
      stderr: stderr || undefined,
      stdout: stdout || undefined,
      wallS,
    };
  if (dead)
    return {
      error: 'dead',
      code,
      stderr: stderr || undefined,
      stdout: stdout || undefined,
      wallS,
    };
  const tokens = parseTokensUsed(stdout + stderr);
  if (!existsSync(outFile)) {
    // fix round 1, G1: this is the PRIMARY failure shape the classifier exists for — measured,
    // every rc=1 401/usage-limit failure in the 3982 incident produced no output file, and the
    // classifier was originally wired only into the `code !== 0` branch below, which this early
    // return never reaches (five review angles, one root cause). Classified only when the exit
    // was actually non-zero: `code === 0` with no output file is its own known-benign shape
    // (measured: `-o` pointing into a directory that does not exist) and classifying a clean
    // exit would be meaningless.
    //
    // fix round 2, H6 (finding 5af7ea): `code !== 0` is also true when `code === null` — a
    // signal death from OUTSIDE our own watchdog (an OOM kill, an operator `taskkill`; the
    // liveness probe's own kill and a spawn failure are already excluded above via `dead` and
    // `error`). That transcript can legitimately contain "401" or a usage-limit marker left over
    // from whatever the child was doing when it died, which then invented a `[token-rotten]` /
    // `[usage-limit]` class for a process nobody asked to classify — sending the reader toward
    // re-minting or waiting instead of diagnosing why the process was killed. A signal death gets
    // NO class: `describeExit` already renders it honestly as "killed by signal", and "we do not
    // know why" is the correct answer here, not a guessed one. `code === null` means a signal
    // death and carries no transcript to classify — the identical guard sits at the OTHER
    // non-zero-exit return site below (fix round 3, J2); a later reader must not "simplify"
    // either one back to a bare `code !== 0`.
    const cls = code !== 0 && code !== null ? classifyCodexFailure(stderr, stdout, code) : null;
    return {
      // Review round 1 (findings 117e00 / 6eb952 / fabdc8 / ba25d3 / a54e23 / 0676f1, six
      // angles): this message interpolated the raw `code`, so the SAME signal death the new
      // renderer exists for read as `no output file (rc=null)` one branch over — the exact
      // "null reads as a missing value" misfiling, left standing in the branch a killed
      // child is most likely to reach. callFinderAngle persists this string into the
      // per-finder artifact and the retry summary, so the ambiguity was durable, not just
      // on-screen. The message's INFORMATIVE core is untouched (plan step 3) — the class is
      // ADDED as a suffix, never substituted for it.
      error: `no output file (rc=${describeExit(code)})${cls ? cls.suffix : ''}`,
      code,
      ...(cls
        ? {
            failureClass: cls.failureClass,
            failureClassReportedResetAt: cls.failureClassReportedResetAt,
          }
        : {}),
      stderr: stderr || undefined,
      stdout: stdout || undefined,
      tokens,
      wallS,
    };
  }
  // plan 3637 — the hole this plan exists to close. `code` was captured above and then
  // never consulted on the success path, so a non-zero exit that still left a
  // syntactically valid output file was returned as a SUCCESS, checkpointed as final by
  // callCachedArray, and settled into verdicts by verifyOnce. That is a pass-shaped
  // review — an angle or a verify group that silently under-reports, indistinguishable
  // from a clean one — which is the exact failure this lane fails closed on everywhere
  // else (a failed finder exits 2 rather than reading as a clean angle; a failed verify
  // group escalates rather than dropping).
  //
  // The rule is "non-zero is an error", chosen on MEASUREMENT rather than on the code
  // reading alone (codex-cli 0.152.1, gpt-5.6-luna, 2026-09-02; 14 probes, full table in
  // the plan body). Across every failure mode probed, a non-zero exit NEVER co-occurred
  // with an output file at all, let alone a complete one:
  //   rc=1  bad model id / missing --output-schema file / malformed schema / 401 auth /
  //         a -c value the API rejects          → no output file (5 probes)
  //   rc=2  an argv codex refuses to parse      → no output file (1 probe)
  // And every benign non-fatal condition the plan's risk paragraph named — the ones that
  // would turn this check into a spurious exit-2 storm — exits ZERO with a complete
  // answer: an exec denied by the read-only sandbox, a hook exiting 1 at SessionStart, at
  // Stop and at SessionEnd, and an MCP server whose command does not exist (5 probes, all
  // rc=0, file present, schema key present). So plan option 2 (allowlist benign codes) has
  // nothing to allowlist, and option 3 (validate the answer instead) was not needed to
  // replace an unreliable signal — the exit code is reliable in BOTH directions here.
  //
  // Placed AFTER the existsSync check on purpose, and that placement is the whole of the
  // widening: the far more common "died without writing anything" case keeps its strictly
  // more informative `no output file (rc=N)` message, which already carried the code. This
  // branch therefore fires only in genuinely new territory — a file exists AND the process
  // exited non-zero — which no probe reproduced and which was, until now, silently a pass.
  // (rc=0 with NO output file IS reachable — measured: `-o` pointing into a directory that
  // does not exist — and stays the existsSync branch's business, unchanged.)
  if (code !== 0) {
    // plan 4019: name the failure class instead of leaving a bare "exit N" for a human to
    // diagnose by opening finders/*.stderr.txt. Delegates to the SAME `classifyCodexFailure`
    // helper the no-output branch above uses (fix round 1, G1) — a second hand-rolled copy here
    // is exactly how a third path could drift away from the classifier again. The generic
    // `transport` class deliberately leaves `error` unchanged: "exit N" already says everything a
    // generic failure has to say, and every existing exact-match caller (and test) depends on
    // that string staying exactly `exit ${code}`.
    //
    // `reportedResetAt` is what codex PRINTED, never an authoritative schedule — measured
    // 2026-09-14, the same session that hit "try again at Oct 14th, 2026" was usable again the
    // same afternoon. Folded in as "reported reset" (not "resets") so the string never reads as a
    // promise; a caller must not treat it as "do not retry until then".
    //
    // fix round 3, J2 (findings 9d0237/bd8419/a8946f/19df10/610519 — five angles): the no-output
    // branch above got the `code !== null` exclusion in fix round 2, H6 (a signal death carries
    // no transcript worth classifying — leftover "401" or usage-limit text from whatever the
    // child was doing when it died can fabricate a `[token-rotten]`/`[usage-limit]` label). This
    // branch is the identical shape one call site over — reached whenever `code !== 0`, which is
    // true for `null` too — and had the identical gap. The ENTRY condition stays `code !== 0` on
    // purpose (a signal-killed process must still be reported as an error here, never fall
    // through to the success-parse path below just because it left a syntactically valid file
    // behind); only the CLASSIFICATION is skipped for a signal death. `code === null` means a
    // signal death and carries no transcript to classify — a later reader must not "simplify"
    // either this guard or the no-output branch's back to a bare `code !== 0`.
    const cls = code !== null ? classifyCodexFailure(stderr, stdout, code) : null;
    return {
      error: `exit ${describeExit(code)}${cls ? cls.suffix : ''}`,
      code,
      ...(cls
        ? {
            failureClass: cls.failureClass,
            failureClassReportedResetAt: cls.failureClassReportedResetAt,
          }
        : {}),
      stderr: stderr || undefined,
      stdout: stdout || undefined,
      tokens,
      wallS,
    };
  }
  try {
    const data = JSON.parse(readFileSync(outFile, 'utf8'));
    return { data, code, tokens, wallS };
  } catch (e) {
    return {
      error: `bad json: ${e.message}`,
      code,
      stderr: stderr || undefined,
      stdout: stdout || undefined,
      tokens,
      wallS,
    };
  }
}
