// scripts/coord/claude-env.mjs — moved from this project's Facebook-responder classifier module (plan 3959 T2).
//
// `process.env` minus the two account-override vars a call site must strip before spawning
// `claude -p`, so the child bills the session's own CLAUDE_CONFIG_DIR account rather than a
// foreign token some imported module's dotenv load dragged in (the plan-2141/2228 "429 that
// describes a foreign account" failure mode) — the JS twin of
// backend/scripts/lib/claude_hooks.py's clean_claude_env(). Generic (no vetapp vocabulary), and
// already imported by more than the Facebook classifier alone (gpt-review.mjs), which is why it
// moves to scripts/coord/ rather than staying a fb-responder-owned export.
//
// It also holds the two worker flag lists every `claude -p` launch site spreads into its argv
// (plan 6585), the JS twin of claude_hooks.py's DISABLE_HOOKS_ARGS and WORKER_ISOLATION_ARGS;
// claude-env.test.mjs drift-tests both against the Python file. The generated copy
// shared/src/node/claude-env.mjs serves backend/ code (scripts/project/gen-shared-node.mjs).
//
// No fs, no git, no vetapp-specific knowledge — Rule 3 (docs/coord/scripts-layout.md)
// compliant: node: builtins only, no bare package specifiers, no import outside scripts/coord/.

// The two account-override vars a call site must strip before spawning `claude -p`
// (backend/scripts/lib/claude_hooks.py's _ACCOUNT_OVERRIDE_VARS) — either one, if dragged in
// ambient from some imported module's dotenv load, makes the child bill a DIFFERENT account than
// the session's own CLAUDE_CONFIG_DIR.
// Exported for claude-env.test.mjs's drift test against the Python twin (plan 5383).
export const ACCOUNT_OVERRIDE_VARS = Object.freeze([
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_API_KEY',
]);

/** `process.env` minus the account-override vars — the JS twin of clean_claude_env(). */
export function cleanClaudeEnv(sourceEnv = process.env) {
  const env = { ...sourceEnv };
  for (const key of ACCOUNT_OVERRIDE_VARS) delete env[key];
  return env;
}

// Hooks off for the worker (plan 210 contamination guard): the JS twin of claude_hooks.py's
// DISABLE_HOOKS_ARGS. Order matters: the flag, then its JSON value.
export const DISABLE_HOOKS_ARGS = Object.freeze(['--settings', '{"disableAllHooks":true}']);

// Start the worker with no MCP server and no skill or slash command (plan 6585; measured
// 2026-11-23, plan 6475: about 1.2 GB per worker tree with the session's servers, 0.3 GB without).
// The JS twin of claude_hooks.py's WORKER_ISOLATION_ARGS; the order is fixed.
export const WORKER_ISOLATION_ARGS = Object.freeze([
  '--strict-mcp-config',
  '--disable-slash-commands',
]);
