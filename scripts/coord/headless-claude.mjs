// scripts/coord/headless-claude.mjs — the ONE place a coordination tool builds a headless
// `claude -p` call (plan 6032). A small leaf module: drain-run.mjs (the drain worker runner) and
// operator-lane-judge.mjs (the lane-door judge move-plan runs) both build their calls here, so
// move-plan never imports the heavyweight drain-run module (drain-run.mjs's header says why).
//
// Leaf contract: node built-ins and claude-env.mjs only — never move-plan, drain-run or any
// other coordination module.

import { spawnSync } from 'node:child_process';
import { WORKER_ISOLATION_ARGS, cleanClaudeEnv } from './claude-env.mjs';

// plan 1427 Gate 3 — point-escalation: append the native advisor flag so a drain
// worker's Sonnet session auto-consults a heavy-model advisor at decision forks
// (provenance contradiction, demote-vs-backfill, evidence-reality verdict, gate-
// override temptation — see the drain skill's standing fork-list). The model comes
// from DRAIN_ADVISOR (default 'fable'); an EXPLICITLY EMPTY DRAIN_ADVISOR='' disables
// the flag entirely (opt-out, not just unset). Subagents a worker spawns inherit the
// advisor — documented Claude Code behavior, not this script's doing. Pulled into its
// own pure function so the arg-building logic is unit-testable without spawning.
//
// plan 6585: the drain worker loads no MCP server of its own: `--strict-mcp-config` ignores every
// server the user-level config and the project's gitignored MCP file name. DRAIN_MCP_CONFIG (a
// path) names the one config file whose servers it may load instead, for a plan that must drive
// the operator's browser servers; unset or empty means none. `--mcp-config` is variadic, so it
// sits directly before `--strict-mcp-config` and a flag always ends its list. The worker KEEPS
// skills and slash commands (its prompt runs /claude-review and follows pickup-plan) and KEEPS
// hooks (it is a full unattended session), so it takes neither of the other worker flags.
// `advisor` (plan 6984) overrides DRAIN_ADVISOR for one call: '' turns the advisor off.
export function buildClaudeArgs(prompt, { extraArgs = [], advisor: advisorOverride } = {}) {
  const args = ['-p', prompt, '--output-format', 'json', '--dangerously-skip-permissions'];
  const mcpConfig = process.env.DRAIN_MCP_CONFIG;
  if (typeof mcpConfig === 'string' && mcpConfig !== '') args.push('--mcp-config', mcpConfig);
  args.push('--strict-mcp-config');
  const advisor = advisorOverride ?? process.env.DRAIN_ADVISOR ?? 'fable';
  if (advisor !== '') args.push('--advisor', advisor);
  args.push(...extraArgs);
  return args;
}

// plan 6032: the arguments of a NO-TOOL one-shot call (a judge reads text and answers; it needs no
// tool, no permission bypass, no advisor, no MCP server, no skill and no saved session). The
// system prompt replaces the default one, which keeps the call short and the judge's framing its
// own. The prompt is not here: it goes in on stdin, because Windows caps a command line at 32,767
// characters and a judge may read more than that (plan 8286).
export function buildNoToolArgs({ systemPrompt, model } = {}) {
  const args = ['-p', '--output-format', 'json', '--tools', ''];
  args.push('--no-session-persistence', ...WORKER_ISOLATION_ARGS);
  if (model) args.push('--model', model);
  if (systemPrompt) args.push('--system-prompt', systemPrompt);
  return args;
}

/**
 * Run one no-tool headless call SYNCHRONOUSLY (a lane-entry gate is synchronous). Never throws:
 * returns `{ ok: true, text, costUsd }` or `{ ok: false, error }`.
 *
 * `command` is the binary to spawn (default `claude`); a `.mjs`/`.js` path is run with this
 * node, so a test can point it at a stub script on any platform. `env` is the environment the
 * child gets (default: this process's, with the account-override variables stripped).
 */
export function runNoToolClaudeSync(
  prompt,
  { systemPrompt, model, timeoutMs, command = 'claude', env, cwd } = {},
) {
  const args = buildNoToolArgs({ systemPrompt, model });
  const isScript = /\.(mjs|cjs|js)$/i.test(command);
  const bin = isScript ? process.execPath : command;
  const argv = isScript ? [command, ...args] : args;
  let r;
  try {
    r = spawnSync(bin, argv, {
      input: prompt,
      encoding: 'utf8',
      env: env ?? cleanClaudeEnv(),
      cwd,
      timeout: timeoutMs,
      // A judge reply is one short JSON envelope (about 2 KB measured 2026-11-12, plan 6032 session
      // entry); 8 MiB is node's own execFile default order of magnitude, a ceiling, not a target.
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
  } catch (e) {
    return { ok: false, error: `spawn failed: ${e.message}` };
  }
  // A child that exits before it has read the whole prompt leaves an EPIPE error NEXT TO its exit
  // code, and the code with the child's own text is the answer (plan 8286). With no exit code the
  // error is all there is: a failed spawn, a timeout, too much output.
  if (r.error && r.status === null) {
    const why = r.error.code === 'ETIMEDOUT' ? `timed out after ${timeoutMs}ms` : r.error.message;
    return { ok: false, error: why };
  }
  if (r.status !== 0) {
    // A failed call can still print its JSON envelope (an auth error does: plan 6984 probe);
    // its result text says why, where stderr may carry only a warning.
    let why = String(r.stderr || '');
    try {
      const failed = JSON.parse(r.stdout);
      if (typeof failed?.result === 'string' && failed.result) why = failed.result;
    } catch {
      /* no envelope: keep stderr */
    }
    return { ok: false, error: `exit ${r.status}: ${why.slice(0, 300)}` };
  }
  let envelope;
  try {
    envelope = JSON.parse(r.stdout);
  } catch {
    return { ok: false, error: 'output was not a JSON envelope' };
  }
  if (envelope?.is_error || typeof envelope?.result !== 'string')
    return {
      ok: false,
      error: `claude reported an error: ${String(envelope?.result).slice(0, 300)}`,
    };
  return { ok: true, text: envelope.result, costUsd: Number(envelope.total_cost_usd) || 0 };
}
