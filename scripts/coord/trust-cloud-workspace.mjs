#!/usr/bin/env node
// scripts/coord/trust-cloud-workspace.mjs — plan 4273: mark the repo checkout as a TRUSTED workspace
// in Claude Code's global config (`~/.claude.json`), so the `permissions.allow` rules committed in
// `.claude/settings.json` actually apply in a cloud drain.
//
// WHY THIS EXISTS: Claude Code applies a project's committed `permissions.allow` rules only after the
// workspace trust dialog is accepted for that folder. A `claude -p` / SDK run never shows the dialog,
// so there the rules are ignored with one stderr line, while the same file's hooks still run
// (https://code.claude.com/docs/en/permissions.md § Project allow rules and workspace trust). A cloud
// drain is exactly that kind of run. Measured 2026-09-27 in a zed full-egress cloud session
// (`cse_01N2kUC1aXK3CCgUgH3t7vX3`): "Ignoring 22 permissions.allow entries from .claude/settings.json:
// this workspace has not been trusted ... or set projects["/home/user/vetapp"].hasTrustDialogAccepted:
// true in /root/.claude.json". That is why plan 4261's narrow `railway-staging.mjs` rule never
// pre-empted the auto-mode classifier in the plan-4256 drain: no committed allow rule did, ever.
//
// WHO RUNS IT: the cloud ENVIRONMENT setup script (described in
// `docs/runbooks/cloud-drain-landing.md` § Full-egress env fleet), which runs as root after the clone and BEFORE Claude Code
// starts; the env cache snapshot then keeps the entry for later sessions. The documented fix for a
// `-p` run is exactly this entry (https://code.claude.com/docs/en/errors.md § Workspace has not been
// trusted). A session must never run this on itself mid-session: trust is read at session start, and
// an agent granting itself trust is the classifier-bypass shape the auto-mode classifier refuses. It is
// harmless on a local checkout (interactive sessions already trusted it), but there is no reason to.
//
// Usage (run from inside the checkout):
//   node scripts/coord/trust-cloud-workspace.mjs            # write the entry (idempotent), exit 0
//   node scripts/coord/trust-cloud-workspace.mjs --check    # exit 0 trusted · 1 not trusted; writes nothing
//   [--repo <path>]    the folder to trust; default: git toplevel of the cwd (trust is keyed on the repo root)
//   [--config <path>]  the global config file; default: $CLAUDE_CONFIG_DIR/.claude.json, else ~/.claude.json
// Exit codes: 0 ok · 1 --check found it untrusted · 2 usage / unreadable config (never clobbered).

import { existsSync, readFileSync, statSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, posix, win32 } from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { parseFlags } from './parse-flags.mjs';
import { atomicWriteTextSync } from './atomic-write.mjs';
import { gitRepoIsolatedEnv } from './child-env.mjs';

// The global config Claude Code keeps its per-project trust in: `$CLAUDE_CONFIG_DIR/.claude.json` when
// that variable is set, else `~/.claude.json`. Not coord-config.mjs's resolveConfigDir(): that names the
// config DIRECTORY (`~/.claude` when unset), while this file sits BESIDE it in the home dir.
export function globalConfigPath({ env = process.env, home = homedir() } = {}) {
  return env.CLAUDE_CONFIG_DIR
    ? join(env.CLAUDE_CONFIG_DIR, '.claude.json')
    : join(home, '.claude.json');
}

// The `projects` key Claude Code looks trust up under: the absolute path with FORWARD slashes, on
// every platform (measured 2026-09-27 on Windows 2.1.283: the warning names
// `projects["E:/Temp/…/probe"]`, and an entry keyed `E:\Temp\…\probe` was ignored). `resolve()` hands
// back backslashes on Windows, so normalise; a POSIX path passes through unchanged.
export function trustKey(path, { platform = process.platform } = {}) {
  return platform === 'win32' ? win32.resolve(path).replace(/\\/g, '/') : posix.resolve(path);
}

export function isTrusted(config, repoPath) {
  return config?.projects?.[repoPath]?.hasTrustDialogAccepted === true;
}

// Pure: returns a NEW config with the trust entry set, every other field (top-level and inside the
// project's own entry) preserved, plus whether anything changed.
export function withTrust(config, repoPath) {
  const base = config && typeof config === 'object' && !Array.isArray(config) ? config : {};
  if (isTrusted(base, repoPath)) return { config: base, changed: false };
  const projects = base.projects && typeof base.projects === 'object' ? base.projects : {};
  return {
    config: {
      ...base,
      projects: {
        ...projects,
        [repoPath]: { ...(projects[repoPath] || {}), hasTrustDialogAccepted: true },
      },
    },
    changed: true,
  };
}

// Reads the config; a missing file is an empty config, an unreadable/unparseable one THROWS so the
// caller never overwrites a file it could not understand (it holds the sign-in state).
export function readConfig(path) {
  if (!existsSync(path)) return {};
  const text = readFileSync(path, 'utf8');
  if (!text.trim()) return {};
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${path} is not a JSON object`);
  }
  return parsed;
}

function gitToplevel(cwd) {
  return execFileSync('git', ['rev-parse', '--show-toplevel'], {
    cwd,
    encoding: 'utf8',
    env: gitRepoIsolatedEnv(),
  }).trim();
}

export function main(
  argv = process.argv.slice(2),
  {
    env = process.env,
    cwd = process.cwd(),
    platform = process.platform,
    log = console.log,
    err = console.error,
  } = {},
) {
  let flags;
  try {
    ({ flags } = parseFlags(argv, {
      label: 'trust-cloud-workspace',
      value: ['repo', 'config'],
      boolean: ['check'],
      positionals: false,
      requireValues: true,
    }));
  } catch (e) {
    err(`trust-cloud-workspace: ${e.message}`);
    return 2;
  }
  let repoPath;
  try {
    repoPath = trustKey(flags.repo ? flags.repo : gitToplevel(cwd), { platform });
  } catch {
    err('trust-cloud-workspace: not inside a git checkout; pass --repo <path>');
    return 2;
  }
  const configPath = flags.config ? resolve(flags.config) : globalConfigPath({ env });
  let config;
  try {
    config = readConfig(configPath);
  } catch (e) {
    err(`trust-cloud-workspace: refusing to touch ${configPath}: ${e.message}`);
    return 2;
  }
  if (flags.check) {
    const ok = isTrusted(config, repoPath);
    log(`trust-cloud-workspace: ${repoPath} is ${ok ? '' : 'NOT '}trusted in ${configPath}`);
    return ok ? 0 : 1;
  }
  const { config: next, changed } = withTrust(config, repoPath);
  if (!changed) {
    log(`trust-cloud-workspace: ${repoPath} already trusted in ${configPath}`);
    return 0;
  }
  // Plain read-modify-write, no lock: the only intended caller is the cloud setup script, which runs
  // before any Claude Code process exists, so nothing else writes this file in that window.
  // Keep the file's mode (Claude Code writes it 0600: it carries the signed-in account); a fresh file
  // gets 0600 too. The rename in atomicWriteTextSync would otherwise leave the umask default.
  const mode = existsSync(configPath) ? statSync(configPath).mode & 0o777 : 0o600;
  atomicWriteTextSync(configPath, `${JSON.stringify(next, null, 2)}\n`);
  chmodSync(configPath, mode);
  log(`trust-cloud-workspace: trusted ${repoPath} in ${configPath}`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  process.exit(main());
}
